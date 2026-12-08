import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import { parseOrganizationDocumentBackfillCommandEnv } from "@backend/surfaces/ops/env";
import type { Logger as OpsLogger } from "pino";

export function createOrganizationFixtureRuntime(source: NodeJS.ProcessEnv, logger: OpsLogger) {
  const env = parseOrganizationDocumentBackfillCommandEnv(source);
  return {
    redis: createOwnedRedisClient(env.redis),
    logger,
    clock: { now: Date.now, nowDate: () => new Date() },
    config: { redis: env.redis, organizationDocument: { concurrency: 2, ...env.organizationDocument } },
  };
}
