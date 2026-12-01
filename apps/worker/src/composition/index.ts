import type { Database, DbClient } from "@iam/db";
import { relations } from "@iam/db/relations";
import {
  createSubjectAccessTransitionRecoveryAuthority,
  createSubjectAccessTransitionRepository,
} from "@iam/db/subject-access-transition";
import { createSubjectFactsRedisPublisher } from "@iam/documents/user";
import { createSubjectAccessAuthorityRepository } from "@iam/documents/user/worker";
import { createOrganizationDocumentWorkerModule } from "@iam/jobs/documents/organization";
import { createUserDocumentWorkerModule } from "@iam/jobs/documents/user";
import { createSubjectAccessRepair, createSubjectAccessTransitionRecovery } from "@iam/subject-access/recovery";
import type { WorkerEnv } from "@worker/env";
import { createWorkerHttpApp, startWorkerHttpServer } from "@worker/http/server";
import {
  resolveModuleKeys,
  selectModules,
  selectQueueRegistrations,
  startWorkerModules,
} from "@worker/modules/registry";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { startDocumentRepairSchedule } from "./document-repair-schedule";
import { startEmploymentLifecycle } from "./employment-lifecycle";
import type { WorkerLogger } from "./runtime";
import { createWorkerRuntime } from "./runtime";
import { createWorkerSubjectAccess } from "./subject-access";

export interface CreateWorkerCompositionOptions {
  env: WorkerEnv;
  logger: WorkerLogger;
  database?: { db: Database; close: () => Promise<void> };
  clock?: ReturnType<typeof createWorkerRuntime>["clock"];
}

function createWorkerSubjectAccessRepair(db: DbClient, runtime: ReturnType<typeof createWorkerRuntime>) {
  const {
    barrier: subjectAccessBarrier,
    bootstrap: subjectAccessBootstrap,
    store: subjectAccessStore,
  } = createWorkerSubjectAccess(runtime);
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
      const pg = postgres(options.env.databaseUrl, { connection: { application_name: "iam-worker" } });
      cleanups.push(() => pg.end({ timeout: 5 }));
      db = drizzle({ client: pg, relations });
    }
    const runtime = createWorkerRuntime({ env: options.env, logger: options.logger, clock: options.clock });
    cleanups.push(() => runtime.redis.disconnect());
    const subjectAccess = createWorkerSubjectAccessRepair(db, runtime);
    const userDocumentModule = createUserDocumentWorkerModule({
      db,
      redis: runtime.config.redis,
      subjectFactsRedis: runtime.redis,
      subjectAccessRepair: subjectAccess.repair,
      logger: runtime.logger,
      clock: runtime.clock,
      config: { ...runtime.config.userDocument, backfillBatchSize: options.env.userDocument.repair.limit },
    });
    cleanups.push(() => userDocumentModule.close());
    const organizationDocumentModule = createOrganizationDocumentWorkerModule({
      db,
      redis: runtime.config.redis,
      logger: runtime.logger,
      clock: runtime.clock,
      config: runtime.config.organizationDocument,
    });
    cleanups.push(() => organizationDocumentModule.close());
    const knownModules = [userDocumentModule, organizationDocumentModule];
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
          await Promise.all([runtime.redis.ping(), db.execute(sql`select 1`)]);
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
        enabledModuleKeys,
        logger: runtime.logger,
      });
      scheduleCleanups.push(() => schedule.close());
    }
    if (enabledModuleKeys.includes(userDocumentModule.key)) {
      const employmentLifecycle = startEmploymentLifecycle(db, runtime);
      scheduleCleanups.push(() => employmentLifecycle.close());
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

export type WorkerComposition = Awaited<ReturnType<typeof createWorkerComposition>>;
