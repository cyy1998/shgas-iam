import { createExclusiveRedisTestHarness } from "@iam/test-support/external-test-resources";

export const authRedis = createExclusiveRedisTestHarness();
export const resetAuthApiRedisTestDatabase = () => authRedis.reset(true);
