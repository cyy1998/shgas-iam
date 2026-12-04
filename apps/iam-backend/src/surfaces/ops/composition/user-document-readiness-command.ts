import {
  createCurrentUserDocumentPostgresReadiness,
  createCurrentUserDocumentRedisAccessReadiness,
} from "@backend/documents/core/user/maintenance";
import { createDocumentSubjectAccess } from "@backend/documents/jobs/documents/command";
import { createMaintenancePostgresResources } from "@backend/platform/db/maintenance";
import { closeMaintenanceResources, createOfflineMaintenanceRedis } from "@backend/platform/runtime/maintenance";
import type { RedisConfig } from "@backend/platform/runtime/redis/config";
import type { OpsLogger } from "./runtime";

export function createUserDocumentReadinessCommandComposition(options: {
  databaseUrl: string;
  buildBatchSize: number;
  logger: OpsLogger;
  deadlineMs: number;
  signal: AbortSignal;
  redis?: RedisConfig;
}) {
  const postgres = createMaintenancePostgresResources({ ...options, scope: "user" });
  const clock = { nowDate: () => new Date(), now: Date.now };
  const redis = options.redis ? createOfflineMaintenanceRedis(options.redis, options.signal) : undefined;
  const verifierInput = { db: postgres.db, clock, config: { buildBatchSize: options.buildBatchSize } };
  const gate = redis
    ? createCurrentUserDocumentRedisAccessReadiness({
        ...verifierInput,
        subjectFactsRedis: redis.redis,
        subjectAccessBootstrap: createDocumentSubjectAccess({ redis: redis.redis, clock }).bootstrap,
      })
    : createCurrentUserDocumentPostgresReadiness(verifierInput);
  let closing: Promise<void> | undefined;
  return {
    async verify(input: { batchSize: number; signal?: AbortSignal }) {
      if (redis) await redis.connect();
      return await gate.verify(input);
    },
    shutdown(reason: string) {
      options.logger.info(
        { reason, applicationName: postgres.applicationName },
        `User Document ${redis ? "Redis" : "PostgreSQL"} readiness command shutting down`,
      );
      closing ??= closeMaintenanceResources([Promise.resolve().then(() => redis?.close()), postgres.close(reason)]);
      return closing;
    },
  };
}
