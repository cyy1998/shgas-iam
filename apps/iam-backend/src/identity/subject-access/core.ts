export {
  IamRootClientUnauthorizedError,
  SubjectAccessDisabledError,
  SubjectAccessUnavailableError,
} from "./errors";
export type { LoginIdentity } from "./login";
export { createSubjectProjection } from "./projection";
export {
  createIamRootSessionService,
  type OptionalRootSessionOutcome,
  resolveOptionalPermittedRootSession,
  resolvePermittedRootSession,
} from "./root-session";
