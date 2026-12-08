import {
  createOrganizationDocumentWorkerModule,
  ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY,
} from "@backend/documents/jobs/documents/organization/worker-module";
import {
  createUserDocumentWorkerModule,
  USER_DOCUMENT_WORKER_MODULE_KEY,
} from "@backend/documents/jobs/documents/user/worker-module";
import type { WorkerRuntime } from "@backend/surfaces/worker/bootstrap";

type WorkerModuleDependencies = {
  db: Parameters<typeof createUserDocumentWorkerModule>[0]["db"];
  runtime: WorkerRuntime;
};

const factories = {
  [USER_DOCUMENT_WORKER_MODULE_KEY]: ({ db, runtime }: WorkerModuleDependencies) =>
    createUserDocumentWorkerModule({
      db,
      redis: runtime.config.redis,
      subjectFactsRedis: runtime.redis,
      logger: runtime.logger,
      clock: runtime.clock,
      config: {
        ...runtime.config.userDocument,
        backfillBatchSize: runtime.env.userDocument.repair.limit,
        defaultJobOptions: runtime.env.jobOptions,
        lockDurationMs: runtime.env.bullMqLockDurationMs,
      },
    }),
  [ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY]: ({ db, runtime }: WorkerModuleDependencies) =>
    createOrganizationDocumentWorkerModule({
      db,
      redis: runtime.config.redis,
      logger: runtime.logger,
      clock: runtime.clock,
      config: {
        ...runtime.config.organizationDocument,
        defaultJobOptions: runtime.env.jobOptions,
        lockDurationMs: runtime.env.bullMqLockDurationMs,
      },
    }),
};

export const knownWorkerModuleKeys: ReadonlySet<string> = new Set(Object.keys(factories));

type WorkerModules = { [Key in keyof typeof factories]: ReturnType<(typeof factories)[Key]> };

export function createWorkerModules(dependencies: WorkerModuleDependencies) {
  return Object.fromEntries(
    Object.entries(factories).map(([key, create]) => [key, create(dependencies)]),
  ) as WorkerModules;
}
