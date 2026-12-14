import type { CustomAttributeValues } from "../../custom-attributes";
import type { SubjectClaim, SubjectClaimName } from "../../subject-claim";

export type OptionalSubjectClaim = Exclude<SubjectClaimName, typeof SubjectClaim.SubjectIdentifier>;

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
