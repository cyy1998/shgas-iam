import { createAuditAdapter } from "@admin-api/routes/admin/audit/audit.adapter";
import { createAdminAuthorizationAdapter } from "@admin-api/routes/admin/authorization/authorization.adapter";
import { createClientAdapter } from "@admin-api/routes/admin/client/client.adapter";
import { createClientAdmissionAdapter } from "@admin-api/routes/admin/client-admission/client-admission.adapter";
import { createClientSsoAdapter } from "@admin-api/routes/admin/client-sso/client-sso.adapter";
import { createCustomAttributeAdapter } from "@admin-api/routes/admin/custom-attribute/custom-attribute.adapter";
import { createDelegationAdapter } from "@admin-api/routes/admin/delegation/delegation.adapter";
import { createEmploymentAdapter } from "@admin-api/routes/admin/employment/employment.adapter";
import { createOrganizationAdapter } from "@admin-api/routes/admin/organization/organization.adapter";
import { createOrganizationResponsibilityAdapter } from "@admin-api/routes/admin/organization-responsibility/organization-responsibility.adapter";
import { createPositionAdapter } from "@admin-api/routes/admin/position/position.adapter";
import { createRoleAdapter } from "@admin-api/routes/admin/role/role.adapter";
import { createSessionManagementAdapter } from "@admin-api/routes/admin/session-management/session-management.adapter";
import { createUserAdapter } from "@admin-api/routes/admin/user/user.adapter";
import { createTrpcRoute } from "@admin-api/routes/trpc/trpc.index";
import { createAdminTrpcOperationSurface } from "@admin-api/services/admin-authorization/admin-trpc-operation.surface";
import type { AdminAuditService } from "@admin-api/services/audit/audit.service";
import { createAdminRouter } from "@admin-api/trpc/routers/admin";
import { createAppRouter } from "@admin-api/trpc/trpc.router";
import type { CreateAppOptions } from "@iam/api-core/core/create-app";
import { createRouter } from "@iam/api-core/core/create-router";
import { OK, SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import type { AdminApiRuntimePorts } from "../runtime";
import type { AdminApiServices } from "../services";
import type { AdminApiUseCases } from "../use-cases";

export interface CreateAdminApiRoutesOptions {
  auditService: AdminAuditService;
  runtime: AdminApiRuntimePorts;
  services: AdminApiServices;
  useCases: AdminApiUseCases;
  verifyDatabase: () => Promise<unknown>;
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

  const health = createRouter();
  health.get("/ready", async (c) => {
    try {
      await Promise.all([runtime.redis.ping(), options.verifyDatabase()]);
      return c.json({ status: "ok" }, OK);
    } catch {
      return c.json({ status: "unavailable" }, SERVICE_UNAVAILABLE);
    }
  });

  const routes: CreateAppOptions["routes"] = {
    "./src/routes/health/health.index.ts": { default: health },
    "./src/routes/trpc/trpc.index.ts": { default: createTrpcRoute(appRouter) },
  };

  return {
    appRouter,
    trpcOperationSurface: createAdminTrpcOperationSurface(appRouter),
    routes,
  };
}
