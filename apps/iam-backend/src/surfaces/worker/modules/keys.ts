import {
  ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY,
  USER_DOCUMENT_WORKER_MODULE_KEY,
} from "@backend/documents/jobs/options";

export const BACKCHANNEL_LOGOUT_MODULE_KEY = "oidc-backchannel-logout";
export const WORKER_MODULE_KEYS = [
  USER_DOCUMENT_WORKER_MODULE_KEY,
  ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY,
  BACKCHANNEL_LOGOUT_MODULE_KEY,
] as const;
export type WorkerModuleKey = (typeof WORKER_MODULE_KEYS)[number];
export const knownWorkerModuleKeys: ReadonlySet<string> = new Set(WORKER_MODULE_KEYS);
