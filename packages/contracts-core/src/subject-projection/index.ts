import type { CustomAttributeValues } from "@iam/contracts-core/custom-attributes";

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
export { InvalidSubjectClaimSelectionError } from "./subject-claim-selection.error";

export type OptionalSubjectClaim =
  | "profile:username"
  | "profile:name"
  | "profile:phone"
  | "profile:employments"
  | "iam:authorization";

export interface SubjectOrganization {
  readonly code: string;
  readonly name: string;
  readonly type: string;
}

export interface SubjectOrganizationWithPath extends SubjectOrganization {
  readonly path: readonly SubjectFactsOrganizationPathNode[];
}

export interface SubjectPosition {
  readonly code: string;
  readonly name: string;
}

export interface SubjectFactsOrganizationPathNode extends SubjectOrganization {
  readonly level: number;
  readonly distanceToTarget: number;
}

export interface SubjectFactsOrganization extends SubjectOrganization {
  readonly path: readonly SubjectFactsOrganizationPathNode[];
}

export interface SubjectFactsEmploymentBase {
  readonly isPrimary: boolean;
  readonly organization: SubjectFactsOrganization;
  readonly position: SubjectPosition;
  /** Keys are prefixed with `c:` to preserve arbitrary Client Codes as own properties. */
  readonly clientRoles: Readonly<Partial<Record<string, readonly string[]>>>;
  readonly globalRoles: readonly string[];
}

export interface SubjectFactsSnapshotBase {
  readonly subjectIdentifier: string;
  readonly sourceVersion: string;
  readonly profile: {
    readonly username: string;
    readonly name: string;
    readonly phone: string | null;
    readonly customAttributes?: CustomAttributeValues;
  };
}

export interface EmploymentProfileBase {
  readonly isPrimary: boolean;
  readonly organization: SubjectOrganizationWithPath;
  readonly position: SubjectPosition;
}

export interface ClientAuthorizationEmploymentBase extends EmploymentProfileBase {
  readonly roles: readonly string[];
}

export interface ClientAuthorizationBase {
  readonly employments: readonly ClientAuthorizationEmploymentBase[];
  readonly roles: readonly string[];
}
