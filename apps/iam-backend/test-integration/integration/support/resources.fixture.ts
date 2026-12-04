import { parseIntegrationApiEnv } from "@backend/surfaces/integration/env";
import { requireDedicatedRedisTestUrl } from "@iam/test-support/external-test-resources";

export const testReadTimeouts = { statementTimeoutMs: 120, handlerBudgetMs: 350 };

export function testEnvironment(databaseUrl: string, overrides: NodeJS.ProcessEnv = {}) {
  return parseIntegrationApiEnv({
    NODE_ENV: "test",
    IAM_INTEGRATION_API_SESSION_KERNEL_NAMESPACE: "iam:session",
    IAM_INTEGRATION_API_DATABASE_URL: databaseUrl,
    IAM_INTEGRATION_API_REDIS_URL: requireDedicatedRedisTestUrl(),
    ...overrides,
  });
}
