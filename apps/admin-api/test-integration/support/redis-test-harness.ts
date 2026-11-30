import { createExclusiveRedisTestHarness } from "@iam/test-support/external-test-resources";

export type AdminApiRedisTestHarness = ReturnType<typeof createAdminApiRedisTestHarness>;
export type AdminApiRedisTestScope = Awaited<ReturnType<AdminApiRedisTestHarness["createScope"]>>;

export function createAdminApiRedisTestHarness() {
  const harness = createExclusiveRedisTestHarness();
  return {
    url: harness.url,
    registerStopExecutor: harness.registerStopExecutor,
    reset: harness.reset,
    close: harness.close,
    async createScope() {
      const { clients, clientCode, close } = await harness.openScope("admin-api", ["redis", "observer"]);
      return { ...clients, clientCode, close };
    },
  };
}
