import { createEmploymentSweep } from "@backend/directory/employment/sweep";
import { startDocumentQueue } from "@backend/documents/jobs";
import { createUserDocumentRecorder } from "@backend/documents/jobs/documents/user/write-resources";
import {
  ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY,
  USER_DOCUMENT_WORKER_MODULE_KEY,
} from "@backend/documents/jobs/options";
import { startDocumentWorkers } from "@backend/documents/jobs/worker";
import { createBackchannelLogoutDispatcher } from "@backend/identity/backchannel-logout";
import { cleanupExpiredSessionStorage } from "@backend/identity/session-kernel/postgres";
import { createDatabasePool, type Database, verifyDatabaseConnection } from "@backend/platform/db";
import { createOidcSigningKeys } from "@backend/platform/runtime/oidc-signing";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import { createRuntimeClock } from "@backend/platform/runtime/runtime-primitives";
import { parseWorkerEnv, type WorkerEnv } from "@backend/surfaces/worker/env";
import { createWorkerHttpApp, startWorkerHttpServer } from "@backend/surfaces/worker/http/server";
import { BACKCHANNEL_LOGOUT_MODULE_KEY } from "@backend/surfaces/worker/modules/keys";
import { startEmploymentSchedule } from "./maintenance/employment-schedule";
import { startSessionExpirySchedule } from "./maintenance/session-expiry-schedule";
import type { WorkerLogger } from "./runtime.types";

interface CreateWorkerCompositionOptions {
  env: WorkerEnv;
  logger: WorkerLogger;
  database?: { db: Database; close: () => Promise<void> };
  clock?: ReturnType<typeof createRuntimeClock>;
}

export async function createWorkerComposition(options: CreateWorkerCompositionOptions) {
  const { env, logger, clock = createRuntimeClock() } = options;
  const { enabledModules } = env;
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

    if (enabledModules.includes(BACKCHANNEL_LOGOUT_MODULE_KEY)) {
      const { currentJwkJson, previousJwkJson } = env.oidc;
      if (!currentJwkJson) throw new Error("Missing back-channel logout signing key");
      const dispatcher = createBackchannelLogoutDispatcher({
        db,
        sql: db.$client,
        logger,
        signer: createOidcSigningKeys({ currentJwkJson, previousJwkJson }),
        ...env.backchannelLogout,
      });
      cleanups.push(dispatcher.stop);
      await dispatcher.start();
    }

    const user = enabledModules.includes(USER_DOCUMENT_WORKER_MODULE_KEY) ? env.userDocument : undefined;
    const organization = enabledModules.includes(ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY)
      ? env.organizationDocument
      : undefined;
    const boss = user || organization ? await startDocumentQueue({ databaseUrl: env.databaseUrl, logger }) : undefined;
    if (boss) {
      cleanups.push(() => boss.stop({ graceful: true }));
      await startDocumentWorkers({ boss, db, clock, logger, subjectFactsRedis: redis, user, organization });
    }

    const httpApp = createWorkerHttpApp({
      healthPath: env.http.healthPath,
      enabledModules,
      checkDatabase: () => verifyDatabaseConnection(db),
      checkRedis: () => redis.ping(),
    });
    const httpServer = env.http.enabled ? startWorkerHttpServer(httpApp, env.http.port, env.http.hostname) : undefined;
    if (httpServer)
      cleanups.push(async () => {
        await httpServer.stop(true);
      });
    if (enabledModules.length > 0) {
      const expiry = startSessionExpirySchedule({
        logger,
        cleanup: (signal) => cleanupExpiredSessionStorage(db, { signal }),
      });
      scheduleCleanups.push(expiry.close);
    }
    if (boss && user && env.employmentSweepEnabled) {
      const sweep = createEmploymentSweep({
        db,
        logger,
        clock,
        recordUserDocumentChanges: createUserDocumentRecorder({ boss, clock }),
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

    return { httpApp, shutdown };
  } catch (error) {
    try {
      await closeResources();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Worker composition and cleanup failed");
    }
    throw error;
  }
}

export async function runWorker() {
  const env = parseWorkerEnv();
  const { logger } = await import("@backend/surfaces/worker/lib/logger");
  const composition = await createWorkerComposition({ env, logger });

  process.once("SIGINT", () => void composition.shutdown("SIGINT"));
  process.once("SIGTERM", () => void composition.shutdown("SIGTERM"));

  logger.info(
    {
      enabledModules: env.enabledModules,
      httpEnabled: env.http.enabled,
      port: env.http.enabled ? env.http.port : undefined,
    },
    "worker started",
  );
}
