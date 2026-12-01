import type { db as defaultDb } from "@iam/db";
import {
  createOrganizationDocumentWorkerModule,
  ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY,
} from "@iam/jobs/documents/organization";
import { createUserDocumentWorkerModule, USER_DOCUMENT_WORKER_MODULE_KEY } from "@iam/jobs/documents/user";
import type { SubjectAccessRepair } from "@iam/subject-access/recovery";
import type { WorkerRuntime } from "@worker/composition/runtime";

type WorkerModuleDependencies = {
  db: typeof defaultDb;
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
