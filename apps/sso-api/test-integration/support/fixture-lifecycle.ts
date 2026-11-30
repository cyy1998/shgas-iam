import { createExclusiveRedisTestHarness } from "@iam/test-support/external-test-resources";

export const apiRedis = createExclusiveRedisTestHarness();
export const resetApiRedisTestDatabase = () => apiRedis.reset(true);
