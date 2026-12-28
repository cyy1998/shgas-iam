import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { OrganizationType } from "@iam/contracts-core";
import { resetRedisTestDatabase } from "@iam/test-support/external-test-resources";
import { createOpsDocumentWorker } from "./support/document-worker";
import { createOpsPostgresTestHarness, waitForOpsPostgresLock } from "./support/postgres-test-harness";
import { runOpsCommand } from "./support/run-ops-command";

let pg: Awaited<ReturnType<typeof createOpsPostgresTestHarness>>;
beforeAll(async () => {
  pg = await createOpsPostgresTestHarness();
});
afterAll(async () => {
  await pg?.close();
});
beforeEach(async () => {
  await pg.reset();
});

function command(mode: "verify" | "maintain", expectedExitCode = 0) {
  return {
    args: ["document", "sync", ...(mode === "maintain" ? ["--writers-stopped", "--drained"] : [])],
    env: { NODE_ENV: "test", IAM_OPS_DATABASE_URL: pg.databaseUrl },
    expectedExitCode,
  };
}

test("document sync runs both snapshots concurrently and cancels both blocked reads", async () => {
  await pg.sql.begin(async (tx) => {
    await tx`LOCK TABLE "user", organization IN ACCESS EXCLUSIVE MODE`;
    await runOpsCommand(command("verify", 143), async (signal) => {
      await Promise.all([waitForOpsPostgresLock(pg, "user", signal), waitForOpsPostgresLock(pg, "org", signal)]);
    });
  });
  const sessions = await pg.sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
    AND (application_name LIKE 'iam-user-%' OR application_name LIKE 'iam-org-%')`;
  expect(sessions.length).toBe(0);
}, 15_000);

test("document sync publishes missing rows, then only rebuilds the changed kind once", async () => {
  const stops: Array<() => Promise<void> | void> = [];
  const versions = async () => {
    const [row] = await pg.sql`SELECT
      (SELECT requested_version::int FROM user_document WHERE user_id = 1) AS u,
      (SELECT requested_version::int FROM organization_document WHERE organization_id = 1) AS o`;
    return row;
  };
  await pg.sql`INSERT INTO "user" (id, username, name) VALUES (1, 'sync', 'Example')`;
  await pg.sql`INSERT INTO organization (id, org_code, org_name, path, level, org_type)
    VALUES (1, 'ROOT', 'Root', '/1', 1, ${OrganizationType.Department})`;
  await pg.sql`INSERT INTO organization_closure (ancestor_id, descendant_id, depth) VALUES (1,1,0)`;
  await runOpsCommand(command("verify", 1));
  expect(await versions()).toEqual({ u: null, o: null });
  try {
    const worker = await createOpsDocumentWorker(pg, stops);
    await worker.startConsumers("user");
    await worker.startConsumers("organization");
    await runOpsCommand(command("maintain"));
    expect(await versions()).toEqual({ u: 1, o: 1 });
    await pg.sql`UPDATE "user" SET name = 'Changed' WHERE id = 1`;
    await runOpsCommand(command("maintain"));
    expect(await versions()).toEqual({ u: 2, o: 1 });
    await pg.sql`UPDATE organization SET org_name = 'Renamed' WHERE id = 1`;
    await runOpsCommand(command("maintain"));
    expect(await versions()).toEqual({ u: 2, o: 2 });
    await runOpsCommand(command("maintain"));
    await runOpsCommand(command("verify"));
    expect(await versions()).toEqual({ u: 2, o: 2 });
  } finally {
    await resetRedisTestDatabase(stops);
  }
}, 30_000);

test("a second maintenance command cannot enqueue from the same stale snapshot", async () => {
  await pg.sql.begin(async (tx) => {
    await tx`LOCK TABLE "user" IN ACCESS EXCLUSIVE MODE`;
    await runOpsCommand(command("maintain", 143), async (signal) => {
      await waitForOpsPostgresLock(pg, "user", signal);
      const competing = await runOpsCommand(command("maintain", 1));
      expect(competing.output).toContain("already running");
    });
  });
  await runOpsCommand(command("maintain"));
}, 15_000);

test("unresolved document dead letters block maintenance even when the snapshots are clean", async () => {
  await pg.sql`INSERT INTO pgboss.job (name, source_name) VALUES ('document-dead', 'user-expand')`;
  await runOpsCommand(command("maintain", 1));
  await runOpsCommand(command("verify"));
});
