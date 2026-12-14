import { expect, test } from "bun:test";
import { ClientStatus } from "@iam/contracts-core";
import { createGatewayComposition } from "../../src/composition";
import { parseGatewayEnv } from "../../src/platform/env";
import { seedGatewayClient, useGatewayTestDatabase } from "../support/database.fixture";

const getDatabase = useGatewayTestDatabase();

test("Gateway HTTP observes current PostgreSQL credentials, lifecycle and datasource failure", async () => {
  const database = getDatabase();
  const composition = createGatewayComposition(
    parseGatewayEnv({
      IAM_GATEWAY_ENV: "test",
      IAM_GATEWAY_DATABASE_URL: database.databaseUrl,
      IAM_GATEWAY_APISIX_ADMIN_URL: "http://127.0.0.1:1/apisix/admin",
      IAM_GATEWAY_APISIX_ADMIN_KEY: "synthetic-admin-key",
      IAM_GATEWAY_MAX_REQUEST_BYTES: "4096",
    }),
  );
  const request = (scope = "test:tender", secret?: string) =>
    composition.app.request("/validate", {
      method: "POST",
      headers: { "content-type": "application/json", ...(secret ? { apikey: secret } : {}) },
      body: JSON.stringify({ scope, yaml: "service: {}" }),
    });
  try {
    for (const client of [
      {
        clientCode: "tender",
        clientName: "Tender",
        clientSecret: "old-secret",
        status: ClientStatus.Enable,
      },
      {
        clientCode: "other",
        clientName: "Other",
        clientSecret: "same-secret",
        status: ClientStatus.Enable,
      },
      {
        clientCode: "also",
        clientName: "Also",
        clientSecret: "same-secret",
        status: ClientStatus.Enable,
      },
    ]) {
      await seedGatewayClient(database, client);
    }
    const accepted = await request("test:tender", "old-secret");
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).data).toMatchObject({ valid: true, resources: { services: 1 } });
    const mismatch = await request("prod:tender", "old-secret");
    expect(mismatch.status).toBe(400);
    expect((await mismatch.json()).code).toBe("GATEWAY_SCOPE_ENV_MISMATCH");
    const oversized = await composition.app.request("/validate", {
      method: "POST",
      headers: { "content-type": "application/json", apikey: "old-secret" },
      body: JSON.stringify({ scope: "test:tender", yaml: "service: {}".repeat(1024) }),
    });
    expect(oversized.status).toBe(413);
    expect((await oversized.json()).code).toBe("GATEWAY_INPUT_TOO_LARGE");
    for (const [scope, secret] of [
      ["test:tender", undefined],
      ["test:tender", "wrong"],
      ["prod:tender", "wrong"],
      ["test:other", "old-secret"],
      ["test:missing", "old-secret"],
    ]) {
      const response = await request(scope, secret);
      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body).toEqual({ code: "GATEWAY_UNAUTHORIZED", message: "Client authentication failed", data: null });
    }
    for (const code of ["other", "also"]) {
      const response = await request(`test:${code}`, "same-secret");
      expect(response.status).toBe(200);
    }
    await database.sql`UPDATE client SET client_secret = 'new-secret' WHERE client_code = 'tender'`;
    const rotated = await request("test:tender", "old-secret");
    expect(rotated.status).toBe(401);
    const current = await request("test:tender", "new-secret");
    expect(current.status).toBe(200);
    for (const status of [ClientStatus.Maintenance, ClientStatus.Disable]) {
      await database.sql`UPDATE client SET status = ${status} WHERE client_code = 'tender'`;
      const response = await request("test:tender", "new-secret");
      expect(response.status).toBe(401);
    }
    await database.sql`
      UPDATE client SET status = ${ClientStatus.Enable}, is_delete = true WHERE client_code = 'tender'
    `;
    const deleted = await request("test:tender", "new-secret");
    expect(deleted.status).toBe(401);
    await database.sql.unsafe("ALTER TABLE client RENAME TO unavailable_client");
    try {
      await database.sql`
        CREATE VIEW client AS SELECT * FROM unavailable_client
        WHERE current_setting('default_transaction_read_only') = 'on'
          AND current_setting('transaction_read_only') = 'on'
      `;
      try {
        const readOnly = await request("test:other", "same-secret");
        expect(readOnly.status).toBe(200);
      } finally {
        await database.sql`DROP VIEW client`;
      }
      const unavailable = await request("test:tender", "new-secret");
      expect(unavailable.status).toBe(503);
      const unavailableBody = await unavailable.json();
      expect(unavailableBody.code).toBe("GATEWAY_AUTH_UNAVAILABLE");
    } finally {
      await database.sql`ALTER TABLE unavailable_client RENAME TO client`;
    }
  } finally {
    await composition.close();
    const sessions = await database.sql<
      { count: number }[]
    >`SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name = 'iam-gateway' AND datname = current_database()`;
    expect(sessions[0]?.count).toBe(0);
  }
}, 45_000);
