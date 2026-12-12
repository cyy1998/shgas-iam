export { SubjectProjectionNotReadyError } from "./errors";
export {
  parseSubjectClaimSelection,
  SUBJECT_CLAIM_CATALOG,
} from "./internal/catalog";
export type {
  ClientAuthorization,
  ClientAuthorizationEmployment,
  ClientSubjectProjection,
  ClientSubjectProjectionService,
  EmploymentProfile,
  EmploymentResponsibilitySnapshot,
  PermittedClientSubjectProjectionService,
  ResolveClientSubjectInput,
  SubjectClaimSelection,
  SubjectFactsEmployment,
  SubjectFactsSnapshot,
} from "./internal/contract";
export { EmploymentResponsibilitySnapshotSchema } from "./internal/contract";
export { createPermittedClientSubjectProjectionService } from "./internal/projection";
export type {
  ClientAuthorizationBase,
  ClientAuthorizationEmploymentBase,
  EmploymentProfileBase,
  OptionalSubjectClaim,
  SubjectFactsEmploymentBase,
  SubjectFactsOrganization,
  SubjectFactsOrganizationPathNode,
  SubjectFactsSnapshotBase,
  SubjectOrganization,
  SubjectOrganizationWithPath,
  SubjectPosition,
} from "./internal/types";
export { InvalidSubjectClaimSelectionError } from "./subject-claim-selection.error";
