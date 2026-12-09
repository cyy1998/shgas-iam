import { router } from "@backend/surfaces/admin/lib/trpc";
import type { AuditAdapter } from "@backend/surfaces/admin/routes/admin/audit/audit.adapter";
import type { AdminAuthorizationAdapter } from "@backend/surfaces/admin/routes/admin/authorization/authorization.adapter";
import type { ClientAdapter } from "@backend/surfaces/admin/routes/admin/client/client.adapter";
import type { ClientAdmissionRouter } from "@backend/surfaces/admin/routes/admin/client-admission/client-admission.adapter";
import type { ClientSsoRouter } from "@backend/surfaces/admin/routes/admin/client-sso/client-sso.adapter";
import type { CustomAttributeRouter } from "@backend/surfaces/admin/routes/admin/custom-attribute/custom-attribute.adapter";
import type { DelegationAdapter } from "@backend/surfaces/admin/routes/admin/delegation/delegation.adapter";
import type { EmploymentAdapter } from "@backend/surfaces/admin/routes/admin/employment/employment.adapter";
import type { OrganizationAdapter } from "@backend/surfaces/admin/routes/admin/organization/organization.adapter";
import type { OrganizationResponsibilityAdapter } from "@backend/surfaces/admin/routes/admin/organization-responsibility/organization-responsibility.adapter";
import type { PositionAdapter } from "@backend/surfaces/admin/routes/admin/position/position.adapter";
import type { RoleAdapter } from "@backend/surfaces/admin/routes/admin/role/role.adapter";
import type { SessionManagementAdapter } from "@backend/surfaces/admin/routes/admin/session-management/session-management.adapter";
import type { createSystemConfigAdapter } from "@backend/surfaces/admin/routes/admin/system-config/system-config.adapter";
import type { UserAdapter } from "@backend/surfaces/admin/routes/admin/user/user.adapter";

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
  systemConfig: ReturnType<typeof createSystemConfigAdapter>;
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
    systemConfig: deps.systemConfig,
  });
}

export type AdminRouter = ReturnType<typeof createAdminRouter>;
