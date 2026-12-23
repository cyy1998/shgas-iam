import { createEmploymentSweep } from "@backend/directory/employment/sweep";
import { createUserDocumentWriteResources } from "@backend/documents/jobs/documents/user/write-resources";
import { USER_DOCUMENT_WORKER_MODULE_KEY } from "@backend/documents/jobs/options";
import { cleanupExpiredSessionStorage } from "@backend/identity/session-kernel/postgres";
import { createDatabasePool, type Database, verifyDatabaseConnection } from "@backend/platform/db";
import { closeMaintenancePostgresInvocation } from "@backend/platform/db/maintenance";
import { EnvConfigurationError } from "@backend/platform/runtime/env-schema";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import { createRuntimeClock } from "@backend/platform/runtime/runtime-primitives";
import { parseDocumentRepairInvocation, parseWorkerEnv, type WorkerEnv } from "@backend/surfaces/worker/env";
import { createWorkerHttpApp, startWorkerHttpServer } from "@backend/surfaces/worker/http/server";
import { BACKCHANNEL_LOGOUT_MODULE_KEY, WORKER_MODULE_KEYS } from "@backend/surfaces/worker/modules/keys";
import { type WorkerQueueRegistration, workerModuleFactories } from "@backend/surfaces/worker/modules/registry";
import { startDocumentRepairSchedule } from "./maintenance/document-repair-schedule";
import { startEmploymentSchedule } from "./maintenance/employment-schedule";
import { startSessionExpirySchedule } from "./maintenance/session-expiry-schedule";
import type { WorkerLogger, WorkerRuntime } from "./runtime.types";

interface CreateWorkerCompositionOptions {
  env: WorkerEnv;
  entryPath?: string;
  logger: WorkerLogger;
  database?: { db: Database; close: () => Promise<void> };
  clock?: WorkerRuntime["clock"];
}

export async function createWorkerComposition(options: CreateWorkerCompositionOptions) {
  const { env, logger, clock = createRuntimeClock() } = options;
  const { enabledModules } = env;
  const dashboardKeys = env.dashboard.enabled ? env.dashboard.queues : [];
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
    const database = options.database ?? createDatabasePool(env.databaseUrl, env.dbPool, "iam-worker");
    cleanups.push(database.close);
    const { db } = database;
    const redis = createOwnedRedisClient(env.redis);
    cleanups.push(() => redis.disconnect());

    const dashboardQueues: WorkerQueueRegistration[] = [];
    const startConsumers: Array<() => Promise<void>> = [];
    for (const key of WORKER_MODULE_KEYS) {
      const consume = enabledModules.includes(key);
      const display = key !== BACKCHANNEL_LOGOUT_MODULE_KEY && dashboardKeys.includes(key);
      if (!consume && !display) continue;

      const module = workerModuleFactories[key]({ db, env, redis, logger, clock });
      cleanups.push(module.close);
      if (consume) startConsumers.push(module.startConsumers);
      if (display) dashboardQueues.push(...module.queueRegistrations);
    }
    for (const start of startConsumers) await start();

    const httpApp = createWorkerHttpApp({
      env,
      redis,
      healthState: {
        enabledModules,
        dashboardOnly: enabledModules.length === 0 && env.dashboard.enabled,
        modulesStarted: true,
      },
      dashboardQueues,
      checkHealth: async () => {
        try {
          await Promise.all([redis.ping(), verifyDatabaseConnection(db)]);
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
    const httpServer = env.http.enabled ? startWorkerHttpServer(httpApp, env.http.port, env.http.hostname) : undefined;
    if (httpServer)
      cleanups.push(async () => {
        await httpServer.stop(true);
      });
    if (enabledModules.length > 0) {
      for (const document of ["user", "organization"] as const) {
        const repair = startDocumentRepairSchedule({
          document,
          env,
          entryPath: options.entryPath,
          enabledModuleKeys: enabledModules,
          logger,
          closePostgresInvocation: closeMaintenancePostgresInvocation,
        });
        scheduleCleanups.push(repair.close);
      }
      const expiry = startSessionExpirySchedule({
        logger,
        cleanup: (signal) => cleanupExpiredSessionStorage(db, { signal }),
      });
      scheduleCleanups.push(expiry.close);
    }
    if (env.employmentSweepEnabled && enabledModules.includes(USER_DOCUMENT_WORKER_MODULE_KEY)) {
      const userDocuments = createUserDocumentWriteResources({
        redis: env.redis,
        defaultJobOptions: env.jobOptions,
        logger,
        clock,
      });
      cleanups.push(userDocuments.close);
      const sweep = createEmploymentSweep({
        db,
        logger,
        clock,
        recordUserDocumentChanges: userDocuments.recordChanges,
      });
      const schedule = startEmploymentSchedule({ clock, logger, sweep: sweep.execute });
      scheduleCleanups.push(schedule.close);
    }

    let closing: Promise<void> | undefined;
    function shutdown(signal: string) {
      closing ??= (async () => {
        logger.info({ signal, enabledModules }, "worker shutting down");
        await closeResources();
      })();
      return closing;
    }

    return { dashboardQueues, httpApp, shutdown };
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
      enabledModules: env.enabledModules,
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
