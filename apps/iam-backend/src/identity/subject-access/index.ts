export {
  revokeAllUserSessions,
  revokeClientSessionsByClientCode,
  revokeUserSessionsExcept,
} from "@backend/identity/session-kernel/postgres";
export {
  createIamRootSessionService,
  createSubjectAccessOperations,
  IamRootClientUnauthorizedError,
  type OptionalRootSessionOutcome,
  requireSubjectAccessOperation,
  resolveOptionalPermittedRootSession,
  resolvePermittedRootSession,
  SubjectAccessDisabledError,
  type SubjectAccessOperation,
  SubjectAccessOperationDeniedError,
  type SubjectAccessPermission,
  SubjectAccessPermissionRequiredError,
  type SubjectAccessReadPort,
  type SubjectAccessRecord,
  SubjectAccessUnavailableError,
} from "./core";
export { createSubjectAccessReader, createSubjectAccessSessionStack } from "./runtime";
