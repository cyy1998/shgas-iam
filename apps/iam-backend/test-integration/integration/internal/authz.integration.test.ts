import { afterEach, expect, test } from "bun:test";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedClient } from "@backend/platform/db/testing/seed";
import { createIntegrationApiApp } from "@backend/surfaces/integration/bootstrap";
import { ClientStatus } from "@iam/contracts-core";
import pino from "pino";
import { integrationRedis, resetIntegrationRedisTestDatabase } from "../support/fixture-lifecycle";
import { testEnvironment } from "../support/resources.fixture";

afterEach(resetIntegrationRedisTestDatabase);

test("checks the current Internal Client and rejects missing, unknown, disabled and deleted credentials", async () => {
  const pg = await createDrizzlePostgresTestHarness();
  const logLines: string[] = [];
  const api = await createIntegrationApiApp({
    env: testEnvironment(pg.databaseUrl),
    logger: pino({ level: "info" }, { write: (line) => logLines.push(line) }),
  });
  const close = integrationRedis.registerStopExecutor(api.close);
  try {
    const clients = [
      { clientCode: "active", clientName: "Active Client", clientSecret: "allowed-test-key" },
      { clientCode: "采购 🚚/+&=", clientName: '采购部 "华东" 🚚', clientSecret: "unicode-test-key" },
    ];
    await seedClient(pg.db, {
      clientCode: "disabled",
      clientSecret: "disabled-test-key",
      status: ClientStatus.Disable,
    });
    await seedClient(pg.db, { clientCode: "deleted", clientSecret: "deleted-test-key", isDelete: true });
    for (const client of clients) {
      await seedClient(pg.db, client);
      const response = await api.app.request("/internal/authz", {
        headers: { apikey: client.clientSecret, "IP-Chain": "192.0.2.10" },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ code: 200, message: "success", data: true });
      expect(response.headers.get("cache-control")).toBe("no-store");
      const raw = response.headers.get("X-Client-Info") ?? "";
      const decoded = Buffer.from(raw, "base64");
      expect(decoded.toString("base64")).toBe(raw);
      expect(JSON.parse(decoded.toString("utf8"))).toEqual({
        version: 1,
        clientCode: client.clientCode,
        clientName: client.clientName,
      });
    }
    const deniedKeys = [undefined, "unknown-test-key", "disabled-test-key", "deleted-test-key"];
    for (const key of deniedKeys) {
      const denied = await api.app.request("/internal/authz", { headers: key ? { apikey: key } : {} });
      expect(denied.status).toBe(401);
      expect(denied.headers.get("cache-control")).toBe("no-store");
      expect(denied.headers.has("X-Client-Info")).toBe(false);
    }
    const checks = logLines
      .map((line) => JSON.parse(line))
      .filter((log) => log.event === "auth.internal_authorization.checked");
    expect(checks).toHaveLength(clients.length + deniedKeys.length);
    for (const [index, client] of clients.entries()) {
      expect(checks[index]).toMatchObject({
        requestId: expect.any(String),
        sourceIp: "192.0.2.10",
        hasClientSecret: true,
        clientCode: client.clientCode,
      });
    }
    for (const [index, key] of deniedKeys.entries()) {
      const check = checks[clients.length + index];
      expect(check).toMatchObject({ requestId: expect.any(String), hasClientSecret: key !== undefined });
      expect(check).not.toHaveProperty("clientCode");
    }
    expect(logLines.join("")).not.toContain("-test-key");
  } finally {
    try {
      await close();
    } finally {
      await pg.close();
    }
  }
});
