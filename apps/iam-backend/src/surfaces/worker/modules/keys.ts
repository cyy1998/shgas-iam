import {
  ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY,
  USER_DOCUMENT_WORKER_MODULE_KEY,
} from "@backend/documents/jobs/options";

export const BACKCHANNEL_LOGOUT_MODULE_KEY = "oidc-backchannel-logout";
export const WORKER_MODULE_KEYS = [
  BACKCHANNEL_LOGOUT_MODULE_KEY,
  USER_DOCUMENT_WORKER_MODULE_KEY,
  ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY,
] as const;
export type WorkerModuleKey = (typeof WORKER_MODULE_KEYS)[number];
export function isWorkerModuleKey(key: string): key is WorkerModuleKey {
  return WORKER_MODULE_KEYS.some((known) => known === key);
}
