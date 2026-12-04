import { router } from "@admin-api/lib/trpc";
import type { AuditAdapter } from "@admin-api/routes/admin/audit/audit.adapter";
import type { AdminAuthorizationAdapter } from "@admin-api/routes/admin/authorization/authorization.adapter";
import type { ClientAdapter } from "@admin-api/routes/admin/client/client.adapter";
import type { ClientAdmissionRouter } from "@admin-api/routes/admin/client-admission/client-admission.adapter";
import type { ClientSsoRouter } from "@admin-api/routes/admin/client-sso/client-sso.adapter";
import type { CustomAttributeRouter } from "@admin-api/routes/admin/custom-attribute/custom-attribute.adapter";
import type { DelegationAdapter } from "@admin-api/routes/admin/delegation/delegation.adapter";
import type { EmploymentAdapter } from "@admin-api/routes/admin/employment/employment.adapter";
import type { OrganizationAdapter } from "@admin-api/routes/admin/organization/organization.adapter";
import type { OrganizationResponsibilityAdapter } from "@admin-api/routes/admin/organization-responsibility/organization-responsibility.adapter";
import type { PositionAdapter } from "@admin-api/routes/admin/position/position.adapter";
import type { RoleAdapter } from "@admin-api/routes/admin/role/role.adapter";
import type { SessionManagementAdapter } from "@admin-api/routes/admin/session-management/session-management.adapter";
import type { UserAdapter } from "@admin-api/routes/admin/user/user.adapter";

export interface CreateAdminRouterDeps {
  delegation: DelegationAdapter["delegationAdminRouter"];
  audit: AuditAdapter["auditAdminRouter"];
  authorization: AdminAuthorizationAdapter["authorizationAdminRouter"];
  clientAdmission: ClientAdmissionRouter;
  clientSso: ClientSsoRouter;
  customAttribute: CustomAttributeRouter;
  client: ClientAdapter["clientAdminRouter"];
  employment: EmploymentAdapter["employmentAdminRouter"];
  organization: OrganizationAdapter["organizationAdminRouter"];
  organizationResponsibility: OrganizationResponsibilityAdapter["organizationResponsibilityAdminRouter"];
  position: PositionAdapter["positionAdminRouter"];
  role: RoleAdapter["roleAdminRouter"];
  sessionManagement: SessionManagementAdapter["sessionManagementAdminRouter"];
  user: UserAdapter["userAdminRouter"];
}

export function createAdminRouter(deps: CreateAdminRouterDeps) {
  return router({
    delegation: deps.delegation,
    audit: deps.audit,
    authorization: deps.authorization,
    organization: deps.organization,
    organizationResponsibility: deps.organizationResponsibility,
    position: deps.position,
    role: deps.role,
    sessionManagement: deps.sessionManagement,
    user: deps.user,
    employment: deps.employment,
    client: deps.client,
    clientAdmission: deps.clientAdmission,
    clientSso: deps.clientSso,
    customAttribute: deps.customAttribute,
  });
}

export type AdminRouter = ReturnType<typeof createAdminRouter>;
