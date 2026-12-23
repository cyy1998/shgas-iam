export const USER_DOCUMENT_WORKER_MODULE_KEY = "user-document";
export const ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY = "organization-document";
export const documentQueues = {
  user: { expand: "user-expand", rebuild: "user-rebuild" },
  organization: { expand: "organization-expand", rebuild: "organization-rebuild" },
} as const;
export const documentDeadLetter = "document-dead";
export const DOCUMENT_RETENTION_SECONDS = 10 * 365 * 24 * 60 * 60;
export const documentChecks = {
  user: "user-document-check",
  organization: "organization-document-check",
} as const;
