import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { runCommand, spawnOwnedProcessTree, startProcess } from "@iam/test-support/process-smoke-harness";

import { createHangingServer } from "../support/hanging-server";

const opsRoot = fileURLToPath(new URL("../../../", import.meta.url));
test("formal Ops help discovers every maintenance group without resource configuration", async () => {
  const result = await runCommand({
    label: "Ops CLI help",
    expectedExitCode: 0,
    completionTimeoutMs: 10_000,

    start: () =>
      spawnOwnedProcessTree({
        executable: process.execPath,
        args: ["--no-env-file", "run", "src/entry/ops.ts", "--help"],
        cwd: opsRoot,
        env: { ...process.env, IAM_OPS_DATABASE_URL: undefined, IAM_OPS_REDIS_URL: undefined },
      }),
  });
  expect(result.output).toContain("iam-ops <group> <operation>");
}, 20_000);

test.each([
  { signal: "SIGTERM", exitCode: 143 },
  { signal: "SIGINT", exitCode: 130 },
] as const)(
  "$signal closes a CLI invocation blocked on PostgreSQL without an unhandled rejection",
  async ({ signal, exitCode }) => {
    const server = await createHangingServer();
    try {
      const processUnderTest = startProcess(
        spawnOwnedProcessTree({
          executable: process.execPath,
          args: ["--no-env-file", "run", "src/entry/ops.ts", "session", "inventory", "--writers-stopped", "--drained"],
          cwd: opsRoot,
          env: { ...process.env, IAM_OPS_DATABASE_URL: `postgres://127.0.0.1:${server.port}/db` },
        }),
        { timeoutMs: 10_000 },
      );
      try {
        await Promise.race([
          server.waitForConnection(AbortSignal.timeout(5000)),
          processUnderTest.completed.then(() => {
            throw new Error(processUnderTest.output());
          }),
        ]);
        expect(processUnderTest.child.kill(signal)).toBe(true);
        const result = await processUnderTest.completed;
        expect(result.outcome).toEqual({ exitCode, signal: null });
        expect(result.executionFailure).toBeUndefined();
        expect(result.cleanupFailure).toBeUndefined();
        expect(processUnderTest.output()).toContain('"reason":"operation-failed"');
        expect(processUnderTest.output()).not.toMatch(/unhandled|UnhandledPromiseRejection/u);
      } finally {
        await processUnderTest.stop();
      }
    } finally {
      await server.close();
    }
  },
  15_000,
);
