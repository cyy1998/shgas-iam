import {
  createCurrentUserDocumentProjectionBundle,
  createSubjectAccessAuthorityRepository,
  createUserDocumentUpdateProcessor,
  repairSubjectAccess,
  repairUserDocument,
  type UserDocumentRepairOptions,
} from "@backend/documents/core/user/maintenance";
import { createSubjectFactsRedisPublisher } from "@backend/documents/core/user/subject-facts";
import {
  createSubjectAccessRepair,
  createSubjectAccessTransitionRecovery,
} from "@backend/identity/subject-access/recovery";
import { createMaintenancePostgresResources } from "@backend/platform/db/maintenance";
import {
  createSubjectAccessTransitionRecoveryAuthority,
  createSubjectAccessTransitionRepository,
} from "@backend/platform/db/subject-access-transition";
import type { createLogger } from "@backend/platform/runtime/logger";
import { closeMaintenanceResources, createOfflineMaintenanceRedis } from "@backend/platform/runtime/maintenance";
import type { RedisConfig } from "@backend/platform/runtime/redis/config";
import { createUserDocumentWriteResources } from "../user/write-resources";
import { createDocumentSubjectAccess } from "./subject-access";

export function createUserDocumentCommandComposition(options: {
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
}) {
  const postgres = createMaintenancePostgresResources({
    databaseUrl: options.env.databaseUrl,
    deadlineMs: options.deadlineMs,
    scope: "user",
    invocationId: options.postgresInvocationId,
  });
  const redis = createOfflineMaintenanceRedis(options.env.redis, options.signal);
  const clock = { nowDate: () => new Date(), now: Date.now };
  const { store, barrier } = createDocumentSubjectAccess({ redis: redis.redis, clock });
  const subjectFactsPublisher = createSubjectFactsRedisPublisher(redis.redis);
  const repair = createSubjectAccessRepair({
    authority: createSubjectAccessAuthorityRepository({
      db: postgres.db,
      subjectFactsPublisher,
    }),
    backlog: store,
    barrier,
    logger: options.logger,
  });
  const transitionRecovery = createSubjectAccessTransitionRecovery({
    authority: createSubjectAccessTransitionRecoveryAuthority({
      transaction: async (callback) => await postgres.db.transaction(async (tx) => await callback(tx)),
    }),
    backlog: store,
    logger: options.logger,
  });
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
    subjectAccessRepairBacklog: store,
    subjectAccessRepair: repair,
    subjectAccessTransitionRecovery: transitionRecovery,
    subjectAccessTransitionReaper: createSubjectAccessTransitionRepository(postgres.db),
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
      repairBacklog: store,
      transitionRecovery,
      transitionReaper: repairDependencies.subjectAccessTransitionReaper,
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
