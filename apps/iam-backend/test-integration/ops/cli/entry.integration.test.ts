import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { runCommand, spawnOwnedProcessTree, startProcess } from "@iam/test-support/process-smoke-harness";

import { createHangingRedisServer } from "../support/hanging-redis-server";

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

test("SIGTERM closes a CLI invocation blocked on Redis without an unhandled rejection", async () => {
  const redis = await createHangingRedisServer();
  try {
    const processUnderTest = startProcess(
      spawnOwnedProcessTree({
        executable: process.execPath,
        args: [
          "--no-env-file",
          "run",
          "src/entry/ops.ts",
          "session",
          "inventory",
          "--layout",
          "unified",
          "--owner",
          "kernel",
          "--kernel-namespace",
          "signal-smoke",
          "--writers-stopped",
          "--drained",
        ],
        cwd: opsRoot,
        env: { ...process.env, IAM_OPS_REDIS_URL: `redis://127.0.0.1:${redis.port}/15` },
      }),
      { timeoutMs: 10_000 },
    );
    try {
      await Promise.race([
        redis.waitForConnection(AbortSignal.timeout(5000)),
        processUnderTest.completed.then(() => {
          throw new Error(processUnderTest.output());
        }),
      ]);
      expect(processUnderTest.child.kill("SIGTERM")).toBe(true);
      const result = await processUnderTest.completed;
      expect(result.outcome).toEqual({ exitCode: 1, signal: null });
      expect(result.executionFailure).toBeUndefined();
      expect(result.cleanupFailure).toBeUndefined();
      expect(processUnderTest.output()).toContain('"reason":"operation-failed"');
      expect(processUnderTest.output()).not.toMatch(/unhandled|UnhandledPromiseRejection/u);
    } finally {
      await processUnderTest.stop();
    }
  } finally {
    await redis.close();
  }
}, 15_000);
