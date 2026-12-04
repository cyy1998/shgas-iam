import {
  createOrganizationDocumentWorkerModule,
  ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY,
} from "@backend/documents/jobs/documents/organization/worker-module";
import {
  createUserDocumentWorkerModule,
  USER_DOCUMENT_WORKER_MODULE_KEY,
} from "@backend/documents/jobs/documents/user/worker-module";
import type { SubjectAccessRepair } from "@backend/identity/subject-access/recovery";
import type { WorkerRuntime } from "@backend/surfaces/worker/bootstrap";

type WorkerModuleDependencies = {
  db: Parameters<typeof createUserDocumentWorkerModule>[0]["db"];
  runtime: WorkerRuntime;
  subjectAccessRepair: SubjectAccessRepair;
};

const factories = {
  [USER_DOCUMENT_WORKER_MODULE_KEY]: ({ db, runtime, subjectAccessRepair }: WorkerModuleDependencies) =>
    createUserDocumentWorkerModule({
      db,
      redis: runtime.config.redis,
      subjectFactsRedis: runtime.redis,
      subjectAccessRepair,
      logger: runtime.logger,
      clock: runtime.clock,
      config: { ...runtime.config.userDocument, backfillBatchSize: runtime.env.userDocument.repair.limit },
    }),
  [ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY]: ({ db, runtime }: WorkerModuleDependencies) =>
    createOrganizationDocumentWorkerModule({
      db,
      redis: runtime.config.redis,
      logger: runtime.logger,
      clock: runtime.clock,
      config: runtime.config.organizationDocument,
    }),
};

export const knownWorkerModuleKeys: ReadonlySet<string> = new Set(Object.keys(factories));

type WorkerModules = { [Key in keyof typeof factories]: ReturnType<(typeof factories)[Key]> };

export function createWorkerModules(dependencies: WorkerModuleDependencies) {
  return Object.fromEntries(
    Object.entries(factories).map(([key, create]) => [key, create(dependencies)]),
  ) as WorkerModules;
}
