import {
  createCurrentUserDocumentProjectionBundle,
  createUserDocumentUpdateProcessor,
  repairSubjectAccess,
  repairUserDocument,
  type UserDocumentRepairOptions,
} from "@backend/documents/core/user/maintenance";
import { createMaintenancePostgresResources } from "@backend/platform/db/maintenance";
import type { createLogger } from "@backend/platform/runtime/logger";
import {
  closeMaintenanceResources,
  createOfflineMaintenanceRedis,
  runMaintenanceCommandWithLifecycle,
} from "@backend/platform/runtime/maintenance";
import type { RedisConfig } from "@backend/platform/runtime/redis/config";
import { createRuntimeClock } from "@backend/platform/runtime/runtime-primitives";
import { createUserDocumentWriteResources } from "../user/write-resources";
import { createDocumentSubjectAccessRecovery } from "./subject-access";

interface UserDocumentCommandOptions {
  env: {
    databaseUrl: string;
    redis: RedisConfig;
    userDocument: { rebuildBatchSize: number; repairStaleSeconds: number };
  };
  logger: Pick<ReturnType<typeof createLogger>, "info" | "warn" | "error">;
  deadlineMs: number;
  signal: AbortSignal;
  limit: number;
  postgresInvocationId?: string;
  subjectAccessOnly?: { shutdownMessage: string };
}

export function createUserDocumentCommandComposition(options: UserDocumentCommandOptions) {
  const postgres = createMaintenancePostgresResources({
    databaseUrl: options.env.databaseUrl,
    deadlineMs: options.deadlineMs,
    scope: "user",
    invocationId: options.postgresInvocationId,
  });
  const redis = createOfflineMaintenanceRedis(options.env.redis, options.signal);
  const clock = createRuntimeClock();
  const { repair, repairBacklog, transitionRecovery, transitionReaper, subjectFactsPublisher } =
    createDocumentSubjectAccessRecovery({ db: postgres.db, redis: redis.redis, clock, logger: options.logger });
  const writes = options.subjectAccessOnly
    ? undefined
    : createUserDocumentWriteResources({
        redis: options.env.redis,
        logger: options.logger,
        batchSize: options.env.userDocument.rebuildBatchSize,
      });
  const maintenance = writes
    ? createUserDocumentUpdateProcessor({
        db: postgres.db,
        projection: createCurrentUserDocumentProjectionBundle(),
        jobProducer: writes.jobProducer,
        subjectFactsPublisher,
        subjectAccessRepair: repair,
        clock,
        logger: options.logger,
        batchSize: options.env.userDocument.rebuildBatchSize,
      })
    : undefined;
  const repairDependencies = {
    subjectAccessRepairBacklog: repairBacklog,
    subjectAccessRepair: repair,
    subjectAccessTransitionRecovery: transitionRecovery,
    subjectAccessTransitionReaper: transitionReaper,
    logger: options.logger,
    config: {
      limit: options.limit,
      repairStaleSeconds: options.env.userDocument.repairStaleSeconds,
      transitionStaleSeconds: options.env.userDocument.repairStaleSeconds,
    },
  };
  let closing: Promise<void> | undefined;
  return {
    maintenance,
    clock,
    repair(input: UserDocumentRepairOptions) {
      if (!maintenance) throw new Error("User Document maintenance is required");
      return repairUserDocument({ ...repairDependencies, maintenance, clock }, input);
    },
    repairSubjectAccess(input: Pick<UserDocumentRepairOptions, "limit" | "signal">) {
      return repairSubjectAccess(repairDependencies, input);
    },
    connect: redis.connect,
    subjectAccess: {
      repair,
      repairBacklog,
      transitionRecovery,
      transitionReaper,
    },
    shutdown(reason: string) {
      options.logger.info(
        { reason, applicationName: postgres.applicationName },
        options.subjectAccessOnly?.shutdownMessage ?? "User Document command shutting down",
      );
      closing ??= closeMaintenanceResources([
        Promise.resolve().then(() => redis.close()),
        postgres.close(reason),
        Promise.resolve().then(() => writes?.close()),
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
      return options.subjectAccessOnly
        ? await composition.repairSubjectAccess({ limit: repairOptions.limit, signal })
        : await composition.repair({ ...repairOptions, signal });
    },
  });
}
