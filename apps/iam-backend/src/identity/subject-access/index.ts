export { createSubjectAccessSessionRevocation } from "./adapters/session-kernel.adapter";
export { IamRootClientUnauthorizedError, SubjectAccessDisabledError, SubjectAccessUnavailableError } from "./errors";
export type {
  SubjectAccessOperation,
  SubjectAccessPermission,
  SubjectAccessReadPort,
  SubjectAccessRevocationSummary,
  SubjectAccessSessionTarget,
} from "./operation";
export {
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
  SubjectAccessOperationDeniedError,
  SubjectAccessPermissionRequiredError,
} from "./operation";
export {
  createIamRootSessionService,
  type OptionalRootSessionOutcome,
  resolveOptionalPermittedRootSession,
} from "./root-session";
export { createSubjectAccessRuntime, createSubjectAccessSessionStack } from "./runtime";
export { createSubjectAccessStore, type SubjectAccessStore } from "./store";
export type { SubjectAccessContext } from "./subject-context";
export { encodeSubjectAccessContext, parseSubjectAccessContext } from "./subject-context";
