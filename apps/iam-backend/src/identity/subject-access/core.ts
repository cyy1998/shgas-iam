export { IamRootClientUnauthorizedError, SubjectAccessDisabledError, SubjectAccessUnavailableError } from "./errors";
export type {
  SubjectAccessOperation,
  SubjectAccessPermission,
  SubjectAccessReadPort,
  SubjectAccessRecord,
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
  resolvePermittedRootSession,
} from "./root-session";
