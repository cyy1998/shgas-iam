import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { createExclusiveRedisTestHarness } from "@iam/test-support/external-test-resources";
import { withOwnedTemporaryDirectory } from "@iam/test-support/process-smoke-harness";
import { createOpsPostgresTestHarness } from "../support/postgres-test-harness";
import { runOpsCommand } from "../support/run-ops-command";
import { fixtureInput } from "./fixtures";

let pg: Awaited<ReturnType<typeof createOpsPostgresTestHarness>>;
const redisHarness = createExclusiveRedisTestHarness();
beforeAll(async () => {
  pg = await createOpsPostgresTestHarness();
});
afterAll(async () => {
  await pg?.close();
});
test("initialize source CLI persists authority and registers both document rebuilds", async () => {
  await pg.reset();
  const result = await initializeCommand("source");
  expect(result.output).toContain('"publication":"not-verified"');
  const [counts] = await pg.sql`
    SELECT (SELECT count(*)::int FROM role_assignment) AS assignments,
           (SELECT count(*)::int FROM user_document WHERE dirty_at IS NOT NULL AND source_version IS NULL) AS user_rebuilds,
           (SELECT count(*)::int FROM organization_document WHERE dirty_at IS NOT NULL AND source_version IS NULL) AS organization_rebuilds,
           (SELECT count(*)::int FROM pgboss.job WHERE name IN ('user-rebuild','organization-rebuild') AND state='created') AS jobs
  `;
  expect(counts).toMatchObject({ assignments: 1, user_rebuilds: 1, organization_rebuilds: 1, jobs: 2 });
});

function initializeCommand(operation: "source") {
  const { input, secretEnvironment } = fixtureInput();
  return withOwnedTemporaryDirectory({
    prefix: "iam-initialize-",
    async run(directory) {
      const file = join(directory, "input.json");
      await Bun.write(file, JSON.stringify(input));
      return await runOpsCommand({
        args: ["initialize", operation, "--input", file, "--deadline-ms", "3000"],
        env: {
          NODE_ENV: "test",
          IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON: JSON.stringify({ v1: "ab".repeat(32) }),
          IAM_OPS_DATABASE_URL: pg.databaseUrl,
          IAM_OPS_REDIS_URL: redisHarness.url,
          IAM_OPS_LOG_FORMAT: "json",
          ...secretEnvironment,
        },
      });
    },
  });
}
