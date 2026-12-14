import {
  ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY,
  USER_DOCUMENT_WORKER_MODULE_KEY,
} from "@backend/documents/jobs/options";

const moduleKeys = [USER_DOCUMENT_WORKER_MODULE_KEY, ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY] as const;
export type WorkerModuleKey = (typeof moduleKeys)[number];
export const knownWorkerModuleKeys: ReadonlySet<string> = new Set(moduleKeys);
