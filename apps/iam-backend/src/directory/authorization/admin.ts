export {
  type AdminAuthorizationActor,
  type AdminAuthorizationPolicy,
  type AdminAuthorizedOperation,
  type AdminClientAdmissionAllowedActions,
  type AdminClientSsoAllowedActions,
  type AdminOperationAuthorization,
  type AdminSessionManagementAllowedActions,
  createAdminAuthorizationPolicy,
  getOrganizationResponsibilityAllowedActions,
} from "./internal/admin-authorization.policy";
export type { AdminEmploymentAuthorization } from "./internal/admin-employment-authorization.type";
export {
  ADMIN_OPERATION_REGISTRY,
  type AdminOperationId,
  type AdminOperationInput,
} from "./internal/admin-operation.registry";
export type {
  AdminOrganizationAuthorization,
  AdminOrganizationMutationDenial,
} from "./internal/admin-organization-authorization.type";
export {
  ADMIN_ORGANIZATION_RESPONSIBILITY_LIFECYCLE_OPERATION_IDS,
  type AdminOrganizationResponsibilityAuthorization,
  type OrganizationResponsibilityReadScope,
} from "./internal/admin-organization-responsibility-authorization.type";
export type { AdminUserAuthorization } from "./internal/admin-user-authorization.type";
export {
  type AdminActiveEmploymentRoles,
  createHrAdministrationScopeResolver,
  type HrAdministrationScope,
} from "./internal/hr-administration-scope.resolver";
