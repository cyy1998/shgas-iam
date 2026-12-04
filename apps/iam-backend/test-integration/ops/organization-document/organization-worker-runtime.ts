import type { OpsLogger } from "@backend/surfaces/ops/composition/runtime";
import { parseOrganizationDocumentBackfillCommandEnv } from "@backend/surfaces/ops/env";
import Redis from "ioredis";

export function createOrganizationFixtureRuntime(source: NodeJS.ProcessEnv, logger: OpsLogger) {
  const env = parseOrganizationDocumentBackfillCommandEnv(source);
  return {
    redis: new Redis(env.redis),
    logger,
    clock: { now: Date.now, nowDate: () => new Date() },
    config: { redis: env.redis, organizationDocument: { concurrency: 2, ...env.organizationDocument } },
  };
}
