import {
  createCurrentUserDocumentProjectionBundle,
  createUserDocumentUpdateProcessor,
  repairUserDocument,
  type UserDocumentRepairOptions,
} from "@backend/documents/core/user/maintenance";
import { createSubjectFactsRedisCache } from "@backend/documents/core/user/subject-facts";
import { createMaintenancePostgresResources } from "@backend/platform/db/maintenance";
import type { createLogger } from "@backend/platform/runtime/logger";
import { closeMaintenanceResources, runMaintenanceCommandWithLifecycle } from "@backend/platform/runtime/maintenance";
import type { RedisConfig } from "@backend/platform/runtime/redis/config";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import { createRuntimeClock } from "@backend/platform/runtime/runtime-primitives";
import type { CreateJobQueueInput } from "../../queue";
import { createUserDocumentWriteResources } from "../user/write-resources";

interface UserDocumentCommandOptions {
  env: {
    databaseUrl: string;
    redis: RedisConfig;
    userDocument: { rebuildBatchSize: number; repairStaleSeconds: number };
  };
  logger: Pick<ReturnType<typeof createLogger>, "info" | "warn" | "error">;
  defaultJobOptions?: CreateJobQueueInput["defaultJobOptions"];
  deadlineMs: number;
  signal: AbortSignal;
  limit: number;
  postgresInvocationId?: string;
}

export function createUserDocumentCommandComposition(options: UserDocumentCommandOptions) {
  const postgres = createMaintenancePostgresResources({
    databaseUrl: options.env.databaseUrl,
    deadlineMs: options.deadlineMs,
    scope: "user",
    invocationId: options.postgresInvocationId,
  });
  const redis = createOwnedRedisClient({ ...options.env.redis, maxRetriesPerRequest: 0 });
  const disconnect = () => redis.disconnect();
  options.signal.addEventListener("abort", disconnect, { once: true });
  const clock = createRuntimeClock();
  const writes = createUserDocumentWriteResources({
    redis: options.env.redis,
    defaultJobOptions: options.defaultJobOptions,
    logger: options.logger,
    batchSize: options.env.userDocument.rebuildBatchSize,
  });
  const maintenance = createUserDocumentUpdateProcessor({
    db: postgres.db,
    projection: createCurrentUserDocumentProjectionBundle(),
    jobProducer: writes.jobProducer,
    subjectFactsCache: createSubjectFactsRedisCache(redis, options.logger),
    clock,
    batchSize: options.env.userDocument.rebuildBatchSize,
  });
  let closing: Promise<void> | undefined;
  return {
    maintenance,
    clock,
    repair(input: UserDocumentRepairOptions) {
      return repairUserDocument(
        {
          maintenance,
          clock,
          logger: options.logger,
          config: { limit: options.limit, repairStaleSeconds: options.env.userDocument.repairStaleSeconds },
        },
        input,
      );
    },
    async connect() {
      options.signal.throwIfAborted();
      await redis.ping();
    },
    shutdown(reason: string) {
      options.logger.info({ reason, applicationName: postgres.applicationName }, "User Document command shutting down");
      options.signal.removeEventListener("abort", disconnect);
      closing ??= closeMaintenanceResources([
        Promise.resolve().then(disconnect),
        postgres.close(reason),
        Promise.resolve().then(() => writes.close()),
      ]);
      return closing;
    },
  };
}

export async function executeUserDocumentRepair(
  input: Omit<UserDocumentCommandOptions, "signal"> & {
    signals: Parameters<typeof runMaintenanceCommandWithLifecycle>[0]["signals"];
    repairOptions: Omit<UserDocumentRepairOptions, "signal">;
  },
) {
  const { signals, repairOptions, ...options } = input;
  let composition: ReturnType<typeof createUserDocumentCommandComposition> | undefined;
  return await runMaintenanceCommandWithLifecycle({
    signals,
    deadlineMs: options.deadlineMs,
    async shutdown(reason) {
      await composition?.shutdown(reason);
    },
    async run(signal) {
      composition = createUserDocumentCommandComposition({ ...options, signal });
      await composition.connect();
      return await composition.repair({ ...repairOptions, signal });
    },
  });
}
