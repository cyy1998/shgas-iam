import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import process from "node:process";
import { EmploymentStatus, OrganizationStatus, PositionStatus } from "@iam/contracts-core";
import { PROCESS_SMOKE_TEST_TIMEOUT_MS } from "@iam/test-support/process-smoke-harness";
import { createOpsPostgresTestHarness } from "../support/postgres-test-harness";
import { runOpsCommand } from "../support/run-ops-command";

describe("Employment verifier production command", () => {
  let harness: Awaited<ReturnType<typeof createOpsPostgresTestHarness>>;

  beforeAll(async () => {
    harness = await createOpsPostgresTestHarness();
  });

  beforeEach(async () => {
    await harness.reset();
    await harness.sql`
      INSERT INTO "user" (id, username, name)
      VALUES (1, 'employment-command-user', 'Employment Command User')
    `;
    await harness.sql`
      INSERT INTO position (id, post_code, post_name, status, is_delete)
      VALUES (1, 'EMP-CMD-POS', 'Employment Command Position', ${PositionStatus.Enable}, false)
    `;
    await harness.sql`
      INSERT INTO organization (
        id, org_code, org_name, parent_id, business_parent_id, path, level,
        org_type, status, is_delete
      )
      VALUES (
        1, 'EMP-CMD-ORG', 'Employment Command Organization', -1, -1,
        '/1', 1, 'Department', ${OrganizationStatus.Enable}, false
      )
    `;
    await harness.sql`
      INSERT INTO employment (
        id, user_id, pos_id, dept_id, is_primary, status, start_time,
        end_time, is_delete
      )
      VALUES (1, 1, 1, 1, false, 99, '2026-08-01T00:00:00.000Z', null, false)
    `;
  });

  afterAll(async () => {
    if (harness) await harness.close();
  });

  test(
    "exits non-zero for blockers and succeeds after operator correction",
    async () => {
      const failed = await runCommand(1);

      expect(failed.exitCode).toBe(1);
      expect(failed.output).toContain("Employment verification completed");
      expect(failed.output).toContain("unknown-employment-status");

      await harness.sql`
      UPDATE employment
      SET status = ${EmploymentStatus.Enable}
      WHERE id = 1
    `;

      const passed = await runCommand(0);

      expect(passed.exitCode).toBe(0);
      expect(passed.output).toContain("Employment verification completed");
      expect(passed.output).toContain('"status":"passed"');
    },
    PROCESS_SMOKE_TEST_TIMEOUT_MS,
  );

  async function runCommand(expectedExitCode: number) {
    return await runOpsCommand({
      args: ["employment", "verify"],
      env: {
        ...process.env,
        NODE_ENV: "test",
        IAM_OPS_DATABASE_URL: harness.databaseUrl,
        IAM_OPS_LOG_LEVEL: "info",
        IAM_OPS_LOG_FORMAT: "json",
        FORCE_COLOR: "0",
        NO_COLOR: "1",
      },
      expectedExitCode,
    });
  }
});

test("the command uses Ops configuration and redacts unavailable database credentials", async () => {
  const missing = await runOpsCommand({
    args: ["employment", "verify"],
    env: { IAM_WORKER_DATABASE_URL: "postgresql://private-old-worker/iam" },
    expectedExitCode: 1,
  });
  expect(missing.output).toContain("IAM_OPS_DATABASE_URL");
  expect(missing.output).not.toContain("private-old-worker");

  const unavailable = await runOpsCommand({
    args: ["employment", "verify"],
    env: { NODE_ENV: "test", IAM_OPS_DATABASE_URL: "postgresql://iam:private-cli-secret@127.0.0.1:1/iam" },
    expectedExitCode: 1,
  });
  expect(unavailable.output).toContain("Employment verification failed");
  expect(unavailable.output).not.toContain("private-cli-secret");
  expect(unavailable.output).not.toContain("verification completed");
});
