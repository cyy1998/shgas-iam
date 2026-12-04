import { createExclusiveRedisTestHarness } from "@iam/test-support/external-test-resources";

export type WorkerRedisTestHarness = Awaited<ReturnType<typeof createWorkerRedisTestHarness>>;

export async function createWorkerRedisTestHarness() {
  const harness = createExclusiveRedisTestHarness();
  const { clients, close } = await harness.openScope("worker", ["writer", "observer"]);
  return {
    ...clients,
    commandEnvironment: (): NodeJS.ProcessEnv => ({ NODE_ENV: "test", IAM_WORKER_REDIS_URL: harness.url }),
    close,
  };
}
