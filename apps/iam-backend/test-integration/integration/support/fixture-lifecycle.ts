import { createExclusiveRedisTestHarness } from "@iam/test-support/external-test-resources";

export const integrationRedis = createExclusiveRedisTestHarness();
export const resetIntegrationRedisTestDatabase = () => integrationRedis.reset(true);
