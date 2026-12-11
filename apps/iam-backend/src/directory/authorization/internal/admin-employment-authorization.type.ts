import type { AdminOperationId } from "@backend/directory/authorization/internal/admin-operation.registry";
import type { EmploymentStatus, UserStatus } from "@iam/contracts-core";
import type { AdminAuthorizationReasonCode, AdminEmploymentAllowedActions } from "@iam/contracts-directory";

export interface AdminEmploymentActionFacts {
  status: EmploymentStatus;
  userStatus: UserStatus;
  isPrimary: boolean;
}

export interface AdminEmploymentMutationDenial {
  operationId: AdminOperationId;
  resourceIdentifier: string | number;
  reason: AdminAuthorizationReasonCode;
  concealExistence?: boolean;
}

interface AdminEmploymentAuthorizationBase {
  getAllowedActions: (facts: AdminEmploymentActionFacts) => AdminEmploymentAllowedActions;
  isOrganizationInScope: (organizationId: number) => boolean;
  getAllowedActionsForOrganization: (
    organizationId: number,
    facts: AdminEmploymentActionFacts,
  ) => AdminEmploymentAllowedActions;
  denyMutation: (input: AdminEmploymentMutationDenial) => never;
}

export interface FullAdminEmploymentAuthorization extends AdminEmploymentAuthorizationBase {
  kind: "full";
  rootOrganizationIds: null;
  organizationIds: null;
}

export interface ScopedAdminEmploymentAuthorization extends AdminEmploymentAuthorizationBase {
  kind: "scoped";
  rootOrganizationIds: readonly number[];
  organizationIds: readonly number[];
}

export type AdminEmploymentAuthorization = FullAdminEmploymentAuthorization | ScopedAdminEmploymentAuthorization;
