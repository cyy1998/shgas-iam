import { mock } from "bun:test";
import type { AdminOrganizationResponsibilityAuthorization } from "@backend/directory/authorization/admin";
import { createAdminAuthorizationPolicy } from "@backend/directory/authorization/admin";
import { testFullOrganizationResponsibilityAuthorization } from "@backend/directory/organization-responsibility/__tests__/authorization-fixture";
import type { AdminAuditContext } from "@backend/platform/runtime/audit";
import type { TRPCAppContext } from "@backend/surfaces/admin/lib/trpc";
import type { Hono } from "hono";
import type { AdminAuthenticatedActor, AdminBindings } from "../middlewares/admin-bindings";

export { testFullOrganizationResponsibilityAuthorization };

export const testAdminAuthorizationPolicy = createAdminAuthorizationPolicy({
  hrAdministrationScopeResolver: {
    resolveForActor: async () => null,
  },
  logger: { warn: mock() },
});

export function withTestFullOrganizationResponsibilityAuthorization<TInput, TResult>(useCase: {
  execute: (
    input: TInput,
    options: {
      auditContext?: AdminAuditContext;
      authorization: AdminOrganizationResponsibilityAuthorization;
    },
  ) => TResult;
}) {
  return {
    ...useCase,
    execute: (input: TInput, options: { auditContext?: AdminAuditContext } = {}) =>
      useCase.execute(input, {
        ...options,
        authorization: testFullOrganizationResponsibilityAuthorization,
      }),
  };
}

type TestAdminActorOptions = {
  roles?: AdminAuthenticatedActor["roles"];
  actor?: Partial<Omit<AdminAuthenticatedActor, "roles">>;
};

function createTestAdminActor(
  options?: TestAdminActorOptions,
  current?: AdminAuthenticatedActor,
): AdminAuthenticatedActor {
  return {
    userId: 1,
    username: "admin",
    name: null,
    principalSessionId: null,
    ...current,
    ...options?.actor,
    roles: options?.roles ?? current?.roles ?? ["iam:admin"],
  };
}

export function createTestAdminCallerContext(
  options?: TestAdminActorOptions & Pick<TRPCAppContext, "authorizationPolicy" | "requestId" | "auditContext">,
): TRPCAppContext {
  return {
    requestId: options?.requestId,
    actor: createTestAdminActor(options),
    auditContext: options?.auditContext,
    authorizationPolicy: options?.authorizationPolicy ?? testAdminAuthorizationPolicy,
  };
}

export function addTestAdminAuthorizationMiddleware(app: Hono<AdminBindings>, options?: TestAdminActorOptions) {
  app.use("*", async (c, next) => {
    c.set("adminActor", createTestAdminActor(options, c.var.adminActor));
    await next();
  });
}
