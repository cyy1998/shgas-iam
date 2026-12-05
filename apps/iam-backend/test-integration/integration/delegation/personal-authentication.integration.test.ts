import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createClientSnapshots } from "@backend/identity/client-snapshot/composition";
import { createClientSnapshotRepository } from "@backend/platform/db/client-snapshot";
import { clients } from "@backend/platform/db/schema/public";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedClient, seedUser } from "@backend/platform/db/testing/seed";
import { createIntegrationApiApp } from "@backend/surfaces/integration/bootstrap";
import { ClientStatus, CommonErrorCode } from "@iam/contracts-core";
import { createExclusiveRedisTestHarness, runWithOwnedTestResources } from "@iam/test-support/external-test-resources";
import { eq } from "drizzle-orm";
import pino from "pino";
import { testEnvironment } from "../support/resources.fixture";
import { createSessionFixture } from "../support/session.fixture";
import { personalDelegationClient } from "./personal-delegation.fixture";

test("personal delegation accepts the root cookie and token while enforcing Client and Subject Access", async () => {
  await runWithOwnedTestResources(async ({ registerCleanup }) => {
    const pg = await createDrizzlePostgresTestHarness();
    registerCleanup(pg.close);
    const env = testEnvironment(pg.databaseUrl);
    const redisHarness = createExclusiveRedisTestHarness();
    let disposeRedis = redisHarness.close;
    registerCleanup(() => disposeRedis());
    const {
      clients: { redis },
    } = await redisHarness.openScope("personal-authentication", ["redis"]);
    const api = await createIntegrationApiApp({ env, logger: pino({ enabled: false }) });
    redisHarness.registerStopExecutor(api.close);
    // Reset after successful setup, with the API registered as the first executor to stop.
    disposeRedis = redisHarness.reset;
    const subjectIdentifier = randomUUID();
    await seedClient(pg.db, personalDelegationClient);
    await seedUser(pg.db, { username: "root-owner", name: "Root Owner", subjectIdentifier });
    const sessions = createSessionFixture(redis, env, pg.db);
    const root = await sessions.issueRoot(subjectIdentifier);
    const local = await sessions.openCustomSsoSession(root.observation);
    async function search(headers: Record<string, string>) {
      return await api.app.request("/delegations/search", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: "{}",
      });
    }

    const rootCredentials: Record<string, string>[] = [
      { Cookie: `global_session=${root.bearer}` },
      { Authorization: root.bearer },
    ];
    for (const credentials of rootCredentials) {
      const response = await search({ Client: "iam", ...credentials });
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body).toMatchObject({ data: [] });
    }

    const rejectedCredentials: Record<string, string>[] = [
      { Client: "expenses", Authorization: root.bearer },
      { Client: "expenses", Cookie: `local_expenses_session=${local}; global_session=${root.bearer}` },
      { Client: "iam", Authorization: local },
      { Client: "iam", Cookie: `local_expenses_session=${local}` },
    ];
    for (const headers of rejectedCredentials) {
      const response = await search(headers);
      expect(response.status).toBe(401);
      expect(response.headers.get("Set-Cookie")).toBeNull();
    }

    const deniedCreate = await api.app.request("/delegations", {
      method: "POST",
      headers: { Client: "expenses", Authorization: root.bearer, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(deniedCreate.status).toBe(401);

    const snapshots = createClientSnapshots({ redis, source: createClientSnapshotRepository(pg.db) });
    const headers = { Client: "iam", Cookie: `global_session=${root.bearer}` };
    for (const [status, expectedStatus, expectedCode] of [
      [ClientStatus.Disable, 401, CommonErrorCode.Unauthorized],
      [ClientStatus.Maintenance, 503, CommonErrorCode.Maintenance],
      [ClientStatus.Enable, 200, undefined],
    ] as const) {
      await pg.db.update(clients).set({ status }).where(eq(clients.clientCode, "iam"));
      await snapshots.invalidateClient("iam");
      const response = await search(headers);
      const result = await response.json();
      expect(response.status).toBe(expectedStatus);
      if (expectedCode !== undefined) expect(result.code).toBe(expectedCode);
      if (status === ClientStatus.Maintenance) expect(response.headers.get("Retry-After")).toBe("3");
      expect(response.headers.get("Set-Cookie")).toBeNull();
    }

    await sessions.setAccess(subjectIdentifier, "disabled");
    const blocked = await search({ Client: "iam", Cookie: `global_session=${root.bearer}` });
    expect(blocked.status).toBe(401);
    expect(blocked.headers.get("Set-Cookie")).toContain("global_session=;");
  });
});
