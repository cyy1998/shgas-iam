import type { AdminOperationId } from "@backend/directory/authorization/internal/admin-operation.registry";
import type { UserStatus } from "@iam/contracts-core";
import type { AdminAuthorizationReasonCode, AdminUserAllowedActions } from "@iam/contracts-directory";

export interface AdminUserActionFacts {
  status: UserStatus;
  isDelete: boolean;
  openEmploymentOrganizationIds: readonly number[];
  endedEmploymentOrganizationIds: readonly number[];
}

export interface AdminUserMutationDenial {
  operationId: AdminOperationId;
  resourceIdentifier: string;
  reason: AdminAuthorizationReasonCode;
}

interface AdminUserAuthorizationBase {
  getAllowedActions: (facts: AdminUserActionFacts) => AdminUserAllowedActions;
  denyMutation: (input: AdminUserMutationDenial) => never;
}

export interface FullAdminUserAuthorization extends AdminUserAuthorizationBase {
  kind: "full";
  organizationIds: null;
}

export interface ScopedAdminUserAuthorization extends AdminUserAuthorizationBase {
  kind: "scoped";
  organizationIds: readonly number[];
}

export type AdminUserAuthorization = FullAdminUserAuthorization | ScopedAdminUserAuthorization;
