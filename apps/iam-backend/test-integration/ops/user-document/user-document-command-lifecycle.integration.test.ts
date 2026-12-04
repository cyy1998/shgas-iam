import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { createCurrentUserDocumentProjectionBundle } from "@backend/documents/core/user/worker";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { createUserDocumentReadinessCommandComposition } from "@backend/surfaces/ops/bootstrap";
import { UserStatus } from "@iam/contracts-core";
import {
  requireDedicatedRedisTestUrl,
  resetRedisTestDatabase,
  runWithOwnedTestResources,
} from "@iam/test-support/external-test-resources";
import { spawnOwnedProcessTree, startProcess } from "@iam/test-support/process-smoke-harness";
import { createHangingRedisServer } from "../support/hanging-redis-server";
import { createOpsPostgresTestHarness, waitForOpsPostgresLock } from "../support/postgres-test-harness";
import { runOpsCommand } from "../support/run-ops-command";

const opsRoot = fileURLToPath(new URL("../../../", import.meta.url));

let harness: Awaited<ReturnType<typeof createOpsPostgresTestHarness>>;
beforeAll(async () => {
  harness = await createOpsPostgresTestHarness();
});
beforeEach(async () => {
  await harness.reset();
  await harness.sql`INSERT INTO "user" (id,subject_identifier,username,name,status,is_delete)
    VALUES (1,'00000000-0000-4000-8000-000000000001','lifecycle','Existing user',${UserStatus.Enable},false)`;
  const projection = createCurrentUserDocumentProjectionBundle();
  const document = await projection
    .createBuilder({ db: harness.db, clock: { nowDate: () => new Date() }, batchSize: 1 })
    .buildOne({ userId: 1, sourceVersion: "1" });
  if (!document) throw new Error("Lifecycle fixture failed to build");
  await projection.createRowRepository(harness.db).upsert(document);
  await harness.sql`INSERT INTO user_document_rebuild_state
    (user_id,version,status,processed_at,post_publication_version,post_publication_status,post_publication_completed_at)
    VALUES (1,1,'processed',NOW(),1,'processed',NOW())`;
  await harness.sql`INSERT INTO user_document_outbox (id,source)
    VALUES ('00000000-0000-4000-8000-000000000101','{"change":{"kind":"user","userId":1}}')`;
});
afterAll(async () => {
  try {
    await resetRedisTestDatabase([]);
  } finally {
    await harness?.close();
  }
});

test("the actual User Document verification deadline cancels only its owned blocked read and never reports partial success", async () => {
  const before = await inventory();
  const result = await harness.sql.begin(async (tx) => {
    await tx`LOCK TABLE "user" IN ACCESS EXCLUSIVE MODE`;
    return await runVerify(1, ["--deadline-ms", "100"]);
  });
  const after = await inventory();
  expect(result.output).toContain('"reason":"deadline"');
  expect(result.output).not.toContain("PostgreSQL gate completed");
  expect(after).toEqual(before);
  const applicationName = result.output.match(/"applicationName":"([^"]+)"/u)?.[1];
  expect(applicationName).toBeDefined();
  if (!applicationName) throw new Error("Command omitted its PostgreSQL owner");
  const sessions = await harness.sql`SELECT pid FROM pg_stat_activity
    WHERE application_name=${applicationName} OR application_name=${`${applicationName}-cancel`}`;
  expect([...sessions]).toEqual([]);
}, 20_000);

for (const operation of ["backfill", "repair"] as const) {
  test(`the actual ${operation} deadline closes its blocked backend and preserves durable work for retry`, async () => {
    const before = await inventory();
    const result = await harness.sql.begin(async (tx) => {
      if (operation === "backfill") await tx`LOCK TABLE "user" IN ACCESS EXCLUSIVE MODE`;
      else await tx`LOCK TABLE user_document_outbox IN ACCESS EXCLUSIVE MODE`;
      return await runVerify(1, ["--deadline-ms", "100"], operation);
    });
    const after = await inventory();
    expect(result.output).toContain('"reason":"deadline"');
    expect(result.output).not.toContain('"publication":"not-verified"');
    expect(after).toEqual(before);
  }, 20_000);
}

for (const operation of ["verify-postgres", "backfill", "repair"] as const) {
  test(`the actual ${operation} signal listener cancels its blocked operation and preserves prior work`, async () => {
    const before = await inventory();
    const result = await harness.sql.begin(async (tx) => {
      if (operation === "repair") await tx`LOCK TABLE user_document_outbox IN ACCESS EXCLUSIVE MODE`;
      else await tx`LOCK TABLE "user" IN ACCESS EXCLUSIVE MODE`;
      let blockedOwner: string | undefined;
      const interrupted = await runVerify(143, [], operation, async (signal) => {
        blockedOwner = await waitForOpsPostgresLock(harness, "user", signal);
      });
      const applicationName = interrupted.output.match(/"applicationName":"([^"]+)"/u)?.[1];
      if (!blockedOwner) throw new Error("Did not observe the blocked PostgreSQL owner");
      expect(applicationName).toBe(blockedOwner);
      const sessions = await harness.sql`SELECT pid FROM pg_stat_activity
        WHERE application_name=${blockedOwner} OR application_name=${`${blockedOwner}-cancel`}`;
      expect([...sessions]).toEqual([]);
      return interrupted;
    });
    const after = await inventory();
    expect(result.output).toContain('"reason":"SIGTERM"');
    expect(result.output).not.toContain('"publication":"not-verified"');
    expect(result.output).not.toContain("gate completed");
    expect(after).toEqual(before);
  }, 20_000);
}

for (const args of [["verify-redis"], ["repair", "--subject-access-only"]]) {
  test.each(["deadline", "SIGTERM"] as const)(
    `${args.join(" ")} closes a stalled Redis handshake on %s`,
    async (reason) => {
      await runWithOwnedTestResources(async ({ registerCleanup }) => {
        const redis = await createHangingRedisServer();
        registerCleanup(redis.close);
        const command = startProcess(
          spawnOwnedProcessTree({
            executable: process.execPath,
            args: [
              "--no-env-file",
              "run",
              "src/entry/ops.ts",
              "user-document",
              ...args,
              "--deadline-ms",
              reason === "deadline" ? "300" : "30000",
            ],
            cwd: opsRoot,
            env: {
              ...process.env,
              NODE_ENV: "test",
              IAM_OPS_DATABASE_URL: harness.databaseUrl,
              IAM_OPS_REDIS_URL: `redis://:test-password@127.0.0.1:${redis.port}/15`,
              IAM_OPS_LOG_LEVEL: "info",
              IAM_OPS_LOG_FORMAT: "json",
            },
          }),
          { timeoutMs: 7_000 },
        );
        registerCleanup(command.stop);
        await redis.waitForConnection(AbortSignal.timeout(5_000));
        const started = performance.now();
        if (reason === "SIGTERM") expect(command.child.kill("SIGTERM")).toBe(true);
        const result = await command.completed;

        expect(performance.now() - started).toBeLessThan(1_500);
        expect(result.outcome).toEqual({ exitCode: reason === "deadline" ? 1 : 143, signal: null });
        expect(result.executionFailure).toBeUndefined();
        expect(result.cleanupFailure).toBeUndefined();
        expect(command.output()).toContain(`"reason":"${reason}"`);
        expect(command.output()).toContain("shutting down");
        expect(command.output()).not.toMatch(/gate completed|backlog processed|publication":"not-verified/u);
        expect(redis.connectionCount).toBe(0);
      });
    },
    10_000,
  );
}

test("an already aborted User Document readiness signal prevents a Redis connection", async () => {
  await runWithOwnedTestResources(async ({ registerCleanup }) => {
    const redis = await createHangingRedisServer();
    registerCleanup(redis.close);
    const reason = new Error("already aborted");
    const composition = createUserDocumentReadinessCommandComposition({
      databaseUrl: harness.databaseUrl,
      buildBatchSize: 1,
      logger: createLogger({ nodeEnv: "test", sourceApp: LoggerSourceApp.Ops, logLevel: "silent" }),
      deadlineMs: 300,
      redis: { host: "127.0.0.1", port: redis.port, db: 15 },
      signal: AbortSignal.abort(reason),
    });
    registerCleanup(() => composition.shutdown("command-completed"));
    let failure: unknown;
    try {
      await composition.verify({ batchSize: 1 });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBe(reason);
    expect(redis.connectionCount).toBe(0);
  });
}, 10_000);

async function inventory() {
  const [row] = await harness.sql`SELECT
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM "user" t) AS source,
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY user_id) FROM user_document t) AS documents,
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY user_id) FROM user_document_rebuild_state t) AS states,
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM user_document_outbox t) AS outbox`;
  return row;
}

async function runVerify(
  expectedExitCode: number,
  args: string[],
  operation = "verify-postgres",
  interruptWhen?: (signal: AbortSignal) => Promise<void>,
) {
  const readiness = operation.startsWith("verify-");
  const redisUrl = requireDedicatedRedisTestUrl();
  return await runOpsCommand(
    {
      args: ["user-document", operation, ...args],
      env: {
        ...process.env,
        NODE_ENV: "test",
        IAM_OPS_DATABASE_URL: harness.databaseUrl,
        IAM_OPS_REDIS_URL: readiness ? "redis://127.0.0.1:1/0" : redisUrl,
        IAM_OPS_LOG_LEVEL: "info",
        IAM_OPS_LOG_FORMAT: "json",
        FORCE_COLOR: "0",
        NO_COLOR: "1",
      },
      expectedExitCode,
    },
    interruptWhen,
  );
}

test.each([
  { args: ["verify-postgres"], shutdown: "User Document PostgreSQL readiness command shutting down" },
  { args: ["verify-redis"], shutdown: "User Document Redis readiness command shutting down" },
  { args: ["repair", "--subject-access-only", "--limit", "5"], shutdown: "Ops Subject Access repair shutting down" },
])("cleans up unavailable storage for $args without a completion report", async ({ args, shutdown }) => {
  const result = await runOpsCommand({
    args: ["user-document", ...args],
    env: {
      NODE_ENV: "test",
      IAM_OPS_DATABASE_URL: "postgres://iam:private-command-secret@127.0.0.1:1/iam_test",
      IAM_OPS_REDIS_URL: "redis://127.0.0.1:1/15",
      IAM_OPS_LOG_LEVEL: "info",
    },
    expectedExitCode: 1,
  });
  expect(result.output).toContain(shutdown);
  expect(result.output).toMatch(/User Document (?:readiness|repair) failed;/u);
  expect(result.output).not.toMatch(/gate completed|backlog processed|rebuild job processed|private-command-secret/u);
});
