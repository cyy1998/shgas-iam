import type { CreateAppOptions } from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { createAuditAdapter } from "@backend/surfaces/admin/routes/admin/audit/audit.adapter";
import { createAdminAuthorizationAdapter } from "@backend/surfaces/admin/routes/admin/authorization/authorization.adapter";
import { createClientAdapter } from "@backend/surfaces/admin/routes/admin/client/client.adapter";
import { createClientAdmissionAdapter } from "@backend/surfaces/admin/routes/admin/client-admission/client-admission.adapter";
import { createClientSsoAdapter } from "@backend/surfaces/admin/routes/admin/client-sso/client-sso.adapter";
import { createCustomAttributeAdapter } from "@backend/surfaces/admin/routes/admin/custom-attribute/custom-attribute.adapter";
import { createDelegationAdapter } from "@backend/surfaces/admin/routes/admin/delegation/delegation.adapter";
import { createEmploymentAdapter } from "@backend/surfaces/admin/routes/admin/employment/employment.adapter";
import { createOrganizationAdapter } from "@backend/surfaces/admin/routes/admin/organization/organization.adapter";
import { createOrganizationResponsibilityAdapter } from "@backend/surfaces/admin/routes/admin/organization-responsibility/organization-responsibility.adapter";
import { createPositionAdapter } from "@backend/surfaces/admin/routes/admin/position/position.adapter";
import { createRoleAdapter } from "@backend/surfaces/admin/routes/admin/role/role.adapter";
import { createSessionManagementAdapter } from "@backend/surfaces/admin/routes/admin/session-management/session-management.adapter";
import { createUserAdapter } from "@backend/surfaces/admin/routes/admin/user/user.adapter";
import { createTrpcRoute } from "@backend/surfaces/admin/routes/trpc/trpc.index";
import { createAdminTrpcOperationSurface } from "@backend/surfaces/admin/services/admin-authorization/admin-trpc-operation.surface";
import type { AdminAuditService } from "@backend/surfaces/admin/services/audit/audit.service";
import { createAdminRouter } from "@backend/surfaces/admin/trpc/routers/admin";
import { createAppRouter } from "@backend/surfaces/admin/trpc/trpc.router";
import { OK, SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import type { AdminApiRuntimePorts } from "../runtime/types";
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
