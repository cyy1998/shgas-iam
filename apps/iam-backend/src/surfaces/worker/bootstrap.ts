import { createEmploymentSweep } from "@backend/directory/employment/sweep";
import { createSubjectAccessAuthorityRepository } from "@backend/documents/core/user/maintenance";
import { createUserDocumentInvalidation } from "@backend/documents/core/user/producer";
import { createSubjectFactsRedisPublisher } from "@backend/documents/core/user/subject-facts";
import { createDocumentSubjectAccess } from "@backend/documents/jobs/documents/command";
import { ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY } from "@backend/documents/jobs/documents/organization/worker-module";
import { USER_DOCUMENT_WORKER_MODULE_KEY } from "@backend/documents/jobs/documents/user/worker-module";
import { createUserDocumentWriteResources } from "@backend/documents/jobs/documents/user/write-resources";
import {
  createSubjectAccessRepair,
  createSubjectAccessTransitionRecovery,
} from "@backend/identity/subject-access/recovery";
import { createOwnedDatabase, type Database, type DbClient, verifyDatabaseConnection } from "@backend/platform/db";
import { closeMaintenancePostgresInvocation } from "@backend/platform/db/maintenance";
import {
  createSubjectAccessTransitionRecoveryAuthority,
  createSubjectAccessTransitionRepository,
} from "@backend/platform/db/subject-access-transition";
import { EnvConfigurationError } from "@backend/platform/runtime/env-schema";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import { createRuntimeClock } from "@backend/platform/runtime/runtime-primitives";
import { parseDocumentRepairInvocation, parseWorkerEnv, type WorkerEnv } from "@backend/surfaces/worker/env";
import { createWorkerHttpApp, startWorkerHttpServer } from "@backend/surfaces/worker/http/server";
import { createWorkerModules } from "@backend/surfaces/worker/modules/definitions";
import {
  resolveModuleKeys,
  selectModules,
  selectQueueRegistrations,
  startWorkerModules,
} from "@backend/surfaces/worker/modules/registry";
import type Redis from "ioredis";
import type { Logger } from "pino";
import { startDocumentRepairSchedule } from "./maintenance/document-repair-schedule";
import { startEmploymentSchedule } from "./maintenance/employment-schedule";

export type WorkerLogger = Pick<Logger, "debug" | "info" | "warn" | "error" | "child">;

export interface WorkerRuntime {
  env: WorkerEnv;
  logger: WorkerLogger;
  redis: Redis;
  clock: {
    now: () => number;
    nowDate: () => Date;
  };
  config: {
    redis: WorkerEnv["redis"];
    userDocument: WorkerEnv["userDocument"];
    organizationDocument: WorkerEnv["organizationDocument"];
  };
}

interface CreateWorkerCompositionOptions {
  env: WorkerEnv;
  entryPath?: string;
  logger: WorkerLogger;
  database?: { db: Database; close: () => Promise<void> };
  clock?: WorkerRuntime["clock"];
}

function createWorkerSubjectAccessRepair(db: DbClient, runtime: WorkerRuntime) {
  const {
    barrier: subjectAccessBarrier,
    bootstrap: subjectAccessBootstrap,
    store: subjectAccessStore,
  } = createDocumentSubjectAccess(runtime);
  const subjectAccessAuthority = createSubjectAccessAuthorityRepository({
    db,
    subjectFactsPublisher: createSubjectFactsRedisPublisher(runtime.redis),
  });
  const subjectAccessRepair = createSubjectAccessRepair({
    authority: subjectAccessAuthority,
    backlog: subjectAccessStore,
    barrier: subjectAccessBarrier,
    logger: runtime.logger,
  });
  const subjectAccessTransitionRecovery = createSubjectAccessTransitionRecovery({
    authority: createSubjectAccessTransitionRecoveryAuthority({
      transaction: async (callback) => await db.transaction(async (tx) => await callback(tx)),
    }),
    backlog: subjectAccessStore,
    logger: runtime.logger,
  });
  const subjectAccessTransitionReaper = createSubjectAccessTransitionRepository(db);
  const repairBacklog: Pick<typeof subjectAccessStore, "inspectRepairBacklog"> = subjectAccessStore;
  return {
    barrier: subjectAccessBarrier,
    bootstrap: subjectAccessBootstrap,
    repair: subjectAccessRepair,
    repairBacklog,
    transitionReaper: subjectAccessTransitionReaper,
    transitionRecovery: subjectAccessTransitionRecovery,
  };
}

export async function createWorkerComposition(options: CreateWorkerCompositionOptions) {
  const cleanups: Array<() => void | Promise<void>> = [];

  const scheduleCleanups: Array<() => Promise<void>> = [];

  async function closeResources() {
    const schedules = await Promise.allSettled(scheduleCleanups.map(async (cleanup) => cleanup()));
    const failures: unknown[] = schedules.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    const message = failures.length ? "Worker schedules failed to close" : "Worker resource shutdown failed";
    for (const cleanup of cleanups.toReversed()) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, message);
  }

  try {
    let db: Database;
    if (options.database) {
      db = options.database.db;
    } else {
      const ownedDb = createOwnedDatabase(options.env.databaseUrl, { connection: { application_name: "iam-worker" } });
      cleanups.push(() => ownedDb.close(5));
      db = ownedDb.db;
    }
    const { env, logger } = options;
    const redis = createOwnedRedisClient(env.redis);
    cleanups.push(() => redis.disconnect());
    const runtime: WorkerRuntime = {
      env,
      logger,
      redis,
      clock: options.clock ?? createRuntimeClock(),
      config: { redis: env.redis, userDocument: env.userDocument, organizationDocument: env.organizationDocument },
    };
    const subjectAccess = createWorkerSubjectAccessRepair(db, runtime);
    const modules = createWorkerModules({ db, runtime, subjectAccessRepair: subjectAccess.repair });
    const userDocumentModule = modules[USER_DOCUMENT_WORKER_MODULE_KEY];
    cleanups.push(() => userDocumentModule.close());
    const organizationDocumentModule = modules[ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY];
    cleanups.push(() => organizationDocumentModule.close());
    const knownModules = Object.values(modules);
    const enabledModuleKeys = resolveModuleKeys(options.env.modules.enabled, knownModules);
    const enabledModules = selectModules(options.env.modules.enabled, knownModules);
    const dashboardQueues = selectQueueRegistrations(options.env.dashboard.queues, knownModules);
    await startWorkerModules(enabledModules);

    const httpApp = createWorkerHttpApp({
      env: options.env,
      redis: runtime.redis,
      healthState: {
        enabledModules: enabledModuleKeys,
        dashboardOnly: enabledModuleKeys.length === 0 && options.env.dashboard.enabled,
        modulesStarted: true,
      },
      dashboardQueues,
      checkHealth: async () => {
        try {
          await Promise.all([runtime.redis.ping(), verifyDatabaseConnection(db)]);
          return {
            ready: true,
            dependencies: {
              db: "ok" as const,
              redis: "ok" as const,
            },
          };
        } catch (error) {
          return {
            ready: false,
            dependencies: {
              db: "error" as const,
              redis: "error" as const,
            },
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    });
    const httpServer = options.env.http.enabled
      ? startWorkerHttpServer(httpApp, options.env.http.port, options.env.http.hostname)
      : undefined;
    if (httpServer)
      cleanups.push(async () => {
        await httpServer.stop(true);
      });
    for (const document of ["user", "organization"] as const) {
      const schedule = startDocumentRepairSchedule({
        document,
        env: options.env,
        entryPath: options.entryPath,
        enabledModuleKeys,
        logger: runtime.logger,
        closePostgresInvocation: closeMaintenancePostgresInvocation,
      });
      scheduleCleanups.push(() => schedule.close());
    }
    if (enabledModuleKeys.includes(userDocumentModule.key)) {
      const producer = createUserDocumentWriteResources({ redis: runtime.config.redis, logger: runtime.logger });
      const sweep = createEmploymentSweep({
        db,
        logger: runtime.logger,
        clock: runtime.clock,
        recordUserDocumentChanges: (tx, changes) =>
          createUserDocumentInvalidation({
            db: tx.db,
            lifecycle: tx,
            clock: runtime.clock,
            jobProducer: producer.jobProducer,
          }).recordChanges(changes),
      });
      const schedule = startEmploymentSchedule({ clock: runtime.clock, logger: runtime.logger, sweep: sweep.execute });
      scheduleCleanups.push(async () => {
        try {
          await schedule.close();
        } finally {
          await producer.close();
        }
      });
    }
    if (options.database) cleanups.unshift(options.database.close);

    let closing: Promise<void> | undefined;
    function shutdown(signal: string) {
      closing ??= (async () => {
        runtime.logger.info({ signal, enabledModules: enabledModuleKeys }, "worker shutting down");
        await closeResources();
      })();
      return closing;
    }

    return {
      env: options.env,
      logger: runtime.logger,
      runtime,
      knownModules,
      enabledModules,
      dashboardQueues,
      httpApp,
      httpServer,
      userDocument: userDocumentModule,
      organizationDocument: organizationDocumentModule,
      subjectAccess: {
        barrier: subjectAccess.barrier,
        repair: subjectAccess.repair,
        repairBacklog: subjectAccess.repairBacklog,
        transitionReaper: subjectAccess.transitionReaper,
        transitionRecovery: subjectAccess.transitionRecovery,
      },
      shutdown,
    };
  } catch (error) {
    try {
      await closeResources();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Worker composition and cleanup failed");
    }
    throw error;
  }
}

async function main(entryPath: string) {
  const env = parseWorkerEnv();
  const { logger } = await import("@backend/surfaces/worker/lib/logger");
  const composition = await createWorkerComposition({ env, logger, entryPath });

  process.once("SIGINT", () => void composition.shutdown("SIGINT"));
  process.once("SIGTERM", () => void composition.shutdown("SIGTERM"));

  logger.info(
    {
      enabledModules: composition.enabledModules.map((module) => module.key),
      dashboardEnabled: env.dashboard.enabled,
      httpEnabled: env.http.enabled,
      port: env.http.enabled ? env.http.port : undefined,
    },
    "worker started",
  );
}

export async function runWorker(entryPath: string) {
  if (process.argv[2] === "--internal-document-repair") {
    try {
      if (process.argv.length !== 3) throw new Error("Unexpected private repair arguments");
      const input = parseDocumentRepairInvocation();
      const { executeDocumentRepairInvocation } = await import("@backend/surfaces/worker/maintenance/document-repair");
      await executeDocumentRepairInvocation(input);
    } catch (error) {
      process.exitCode = 1;
      process.stderr.write(
        error instanceof EnvConfigurationError ? `${error.message}\n` : "Invalid private Worker repair invocation.\n",
      );
    }
  } else {
    void main(entryPath);
  }
}
