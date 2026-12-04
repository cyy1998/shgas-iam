import { expect, test } from "bun:test";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedClient } from "@backend/platform/db/testing/seed";
import { createIntegrationApiApp } from "@backend/surfaces/integration/bootstrap";
import { testEnvironment } from "../support/resources.fixture";

const production = {
  NODE_ENV: "production",
  IAM_INTEGRATION_API_SMS_URL: "https://sms.example.test/send",
  IAM_INTEGRATION_API_SMS_SIGNATURE_KEY: "smoke-test-key",
};

test("Integration API test composition refuses to use the runtime Redis database", () => {
  const previous = process.env.IAM_INTEGRATION_API_REDIS_URL;
  try {
    process.env.IAM_INTEGRATION_API_REDIS_URL = process.env.IAM_TEST_REDIS_URL;
    expect(() => testEnvironment("postgresql://localhost/iam_test")).toThrow(
      "must not identify the same Redis database as IAM_INTEGRATION_API_REDIS_URL",
    );
  } finally {
    if (previous === undefined) delete process.env.IAM_INTEGRATION_API_REDIS_URL;
    else process.env.IAM_INTEGRATION_API_REDIS_URL = previous;
  }
});

test("the HTTP routes use independent pools and keep OpenAPI closed in production", async () => {
  const pg = await createDrizzlePostgresTestHarness();
  try {
    await seedClient(pg.db, {
      clientCode: "smoke-entry",
      clientName: "Smoke",
      clientSecret: "smoke-query-key",
    });
    const { app, close } = await createIntegrationApiApp({
      env: testEnvironment(pg.databaseUrl, production),
    });
    try {
      const requests = [
        ["/internal/users/search-dsl", {}],
        ["/internal/organizations/search-dsl", {}],
        ["/internal/delegations/resolve", { usernames: ["missing"], orgCode: "MISSING" }],
      ] as const;
      const queryStatuses = await Promise.all(
        requests.map(async ([path, body]) => {
          const response = await app.request(path, {
            method: "POST",
            headers: { "Content-Type": "application/json", apikey: "smoke-query-key" },
            body: JSON.stringify(body),
          });
          await response.body?.cancel();
          return response.status;
        }),
      );
      const connections = await pg.sql`
          SELECT DISTINCT application_name FROM pg_stat_activity
          WHERE datname = current_database() AND application_name LIKE 'iam-integration-api%'
        `;
      const docs = await app.request("/doc");
      await docs.body?.cancel();
      expect(queryStatuses).toEqual([200, 200, 404]);
      expect(connections).toHaveLength(4);
      expect(docs.status).toBe(404);
    } finally {
      await close();
    }
  } finally {
    await pg.close();
  }
});

test("health remains available when PostgreSQL cannot open the database", async () => {
  const pg = await createDrizzlePostgresTestHarness();
  try {
    const missingDatabase = new URL(pg.databaseUrl);
    missingDatabase.pathname += "_missing";
    const { app, close } = await createIntegrationApiApp({
      env: testEnvironment(missingDatabase.href, production),
    });
    try {
      const deadline = performance.now() + 5_000;
      while (true) {
        const health = await app.request("/health");
        const body = await health.json();
        if (health.ok) {
          expect(body).toEqual({ status: "ok" });
          break;
        }
        if (performance.now() >= deadline) throw new Error("Redis did not become healthy");
        await Bun.sleep(25);
      }
      const ready = await app.request("/ready");
      expect(ready.status).toBe(503);
      expect(await ready.json()).toEqual({ status: "unavailable" });
    } finally {
      await close();
    }
  } finally {
    await pg.close();
  }
}, 20_000);
