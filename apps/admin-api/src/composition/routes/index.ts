import { createAuditAdapter } from "@admin-api/routes/admin/audit/audit.adapter";
import { createAuditRoute } from "@admin-api/routes/admin/audit/audit.index";
import { createAdminAuthorizationAdapter } from "@admin-api/routes/admin/authorization/authorization.adapter";
import { createAdminAuthorizationRoute } from "@admin-api/routes/admin/authorization/authorization.index";
import { createClientAdapter } from "@admin-api/routes/admin/client/client.adapter";
import { createClientRoute } from "@admin-api/routes/admin/client/client.index";
import { createClientAdmissionAdapter } from "@admin-api/routes/admin/client-admission/client-admission.adapter";
import { createClientSsoAdapter } from "@admin-api/routes/admin/client-sso/client-sso.adapter";
import { createCustomAttributeAdapter } from "@admin-api/routes/admin/custom-attribute/custom-attribute.index";
import { createDelegationAdapter } from "@admin-api/routes/admin/delegation/delegation.adapter";
import { createDelegationRoute } from "@admin-api/routes/admin/delegation/delegation.index";
import { createEmploymentAdapter } from "@admin-api/routes/admin/employment/employment.adapter";
import { createEmploymentRoute } from "@admin-api/routes/admin/employment/employment.index";
import { createOrganizationAdapter } from "@admin-api/routes/admin/organization/organization.adapter";
import { createOrganizationRoute } from "@admin-api/routes/admin/organization/organization.index";
import { createOrganizationResponsibilityAdapter } from "@admin-api/routes/admin/organization-responsibility/organization-responsibility.adapter";
import { createOrganizationResponsibilityRoute } from "@admin-api/routes/admin/organization-responsibility/organization-responsibility.index";
import { createPositionAdapter } from "@admin-api/routes/admin/position/position.adapter";
import { createPositionRoute } from "@admin-api/routes/admin/position/position.index";
import { createRoleAdapter } from "@admin-api/routes/admin/role/role.adapter";
import { createRoleRoute } from "@admin-api/routes/admin/role/role.index";
import { createSessionManagementAdapter } from "@admin-api/routes/admin/session-management/session-management.adapter";
import { createSessionManagementRoute } from "@admin-api/routes/admin/session-management/session-management.index";
import { createUserAdapter } from "@admin-api/routes/admin/user/user.adapter";
import { createUserRoute } from "@admin-api/routes/admin/user/user.index";
import { createTrpcRoute } from "@admin-api/routes/trpc/trpc.index";
import { createAdminRestOperationSurface } from "@admin-api/services/admin-authorization/admin-rest-operation.surface";
import { createAdminTrpcOperationSurface } from "@admin-api/services/admin-authorization/admin-trpc-operation.surface";
import type { AdminAuditService } from "@admin-api/services/audit/audit.service";
import { createAdminRouter } from "@admin-api/trpc/routers/admin";
import { createAppRouter } from "@admin-api/trpc/trpc.router";
import type { CreateAppOptions } from "@iam/api-core/core/create-app";
import appConfig from "~admin-api/app.config";
import type { AdminApiRuntimePorts } from "../runtime";
import type { AdminApiServices } from "../services";
import type { AdminApiUseCases } from "../use-cases";

export interface CreateAdminApiRoutesOptions {
  auditService: AdminAuditService;
  runtime: AdminApiRuntimePorts;
  services: AdminApiServices;
  useCases: AdminApiUseCases;
}

export function createAdminApiRouteComposition(options: CreateAdminApiRoutesOptions) {
  const { auditService, runtime, services, useCases } = options;

  const authorizationAdapter = createAdminAuthorizationAdapter();
  const delegationAdapter = createDelegationAdapter({ delegationService: services.delegation });
  const auditAdapter = createAuditAdapter({ auditService });
  const clientAdapter = createClientAdapter({ clientService: services.client });
  const employmentAdapter = createEmploymentAdapter({
    changeEmploymentAvailability: useCases.employment.changeEmploymentAvailability,
    createEmployment: useCases.employment.createEmployment,
    endEmployment: useCases.employment.endEmployment,
    employmentService: services.employment,
    managePrimaryEmployment: useCases.employment.managePrimaryEmployment,
    resignUser: useCases.employment.resignUser,
    transferEmployment: useCases.employment.transferEmployment,
    updateEmployment: useCases.employment.updateEmployment,
  });
  const organizationAdapter = createOrganizationAdapter({
    organizationService: services.organization,
  });
  const organizationResponsibilityAdapter = createOrganizationResponsibilityAdapter({
    createAssignment: useCases.organizationResponsibility.createAssignment,
    manageAssignmentLifecycle: useCases.organizationResponsibility.manageAssignmentLifecycle,
    service: services.organizationResponsibility,
  });
  const positionAdapter = createPositionAdapter({
    positionService: services.position,
  });
  const roleAdapter = createRoleAdapter({ roleService: services.role });
  const sessionManagementAdapter = createSessionManagementAdapter({
    sessionManagementService: services.sessionManagement,
  });
  const userAdapter = createUserAdapter({
    random: runtime.random,
    userService: services.user,
  });

  const clientAdmissionAdapter = createClientAdmissionAdapter(services.clientAdmission);
  const clientSsoAdapter = createClientSsoAdapter(services.clientSso.service);
  const customAttributeAdapter = createCustomAttributeAdapter(services.customAttribute);
  const adminRouter = createAdminRouter({
    delegation: delegationAdapter.delegationAdminRouter,
    clientAdmission: clientAdmissionAdapter.trpc,
    clientSso: clientSsoAdapter.trpc,
    customAttribute: customAttributeAdapter.trpc,
    authorization: authorizationAdapter.authorizationAdminRouter,
    audit: auditAdapter.auditAdminRouter,
    client: clientAdapter.clientAdminRouter,
    employment: employmentAdapter.employmentAdminRouter,
    organization: organizationAdapter.organizationAdminRouter,
    organizationResponsibility: organizationResponsibilityAdapter.organizationResponsibilityAdminRouter,
    position: positionAdapter.positionAdminRouter,
    role: roleAdapter.roleAdminRouter,
    sessionManagement: sessionManagementAdapter.sessionManagementAdminRouter,
    user: userAdapter.userAdminRouter,
  });
  const appRouter = createAppRouter(adminRouter);
  const adminTier = appConfig.tiers.find((tier) => tier.name === "admin");
  if (!adminTier) throw new Error("Admin API config must declare the admin tier");

  const routes: CreateAppOptions["routes"] = {
    "./src/routes/admin/delegation/delegation.index.ts": { default: createDelegationRoute(delegationAdapter) },
    "./src/routes/admin/client-admission/client-admission.index.ts": { default: clientAdmissionAdapter.rest },
    "./src/routes/admin/client-sso/client-sso.index.ts": { default: clientSsoAdapter.rest },
    "./src/routes/admin/custom-attribute/custom-attribute.index.ts": { default: customAttributeAdapter.rest },
    "./src/routes/admin/authorization/authorization.index.ts": {
      default: createAdminAuthorizationRoute(authorizationAdapter),
    },
    "./src/routes/admin/audit/audit.index.ts": {
      default: createAuditRoute(auditAdapter),
    },
    "./src/routes/admin/client/client.index.ts": {
      default: createClientRoute(clientAdapter),
    },
    "./src/routes/admin/employment/employment.index.ts": {
      default: createEmploymentRoute(employmentAdapter),
    },
    "./src/routes/admin/organization/organization.index.ts": {
      default: createOrganizationRoute(organizationAdapter),
    },
    "./src/routes/admin/organization-responsibility/organization-responsibility.index.ts": {
      default: createOrganizationResponsibilityRoute(organizationResponsibilityAdapter),
    },
    "./src/routes/admin/position/position.index.ts": {
      default: createPositionRoute(positionAdapter),
    },
    "./src/routes/admin/role/role.index.ts": {
      default: createRoleRoute(roleAdapter),
    },
    "./src/routes/admin/session-management/session-management.index.ts": {
      default: createSessionManagementRoute(sessionManagementAdapter),
    },
    "./src/routes/admin/user/user.index.ts": {
      default: createUserRoute(userAdapter),
    },
    "./src/routes/trpc/trpc.index.ts": { default: createTrpcRoute(appRouter) },
  };

  return {
    adminRouter,
    appRouter,
    restOperationSurface: createAdminRestOperationSurface(routes, adminTier),
    trpcOperationSurface: createAdminTrpcOperationSurface(appRouter),
    routes,
  };
}
