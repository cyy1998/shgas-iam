import { mock } from "bun:test";
import {
  createAdminAuthorizationPolicy,
  getOrganizationResponsibilityAllowedActions,
} from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.policy";
import type { AdminOrganizationResponsibilityAuthorization } from "@backend/surfaces/admin/services/admin-authorization/admin-organization-responsibility-authorization.type";
import type { AdminAuditContext } from "@backend/surfaces/admin/services/audit/audit.context";
import type { Env, Hono } from "hono";

export const testAdminAuthorizationPolicy = createAdminAuthorizationPolicy({
  hrAdministrationScopeResolver: {
    resolveForActor: async () => null,
  },
  logger: { warn: mock() },
});

export const testFullOrganizationResponsibilityAuthorization = {
  kind: "full",
  readScope: { kind: "full" },
  getAllowedActions: getOrganizationResponsibilityAllowedActions,
  denyMutation: () => {
    throw new Error("mutation denial is outside full-administrator tests");
  },
} as const satisfies AdminOrganizationResponsibilityAuthorization;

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

export function getTestAdminAuthorizationValue(key: string) {
  if (key === "adminAuthorizationPolicy") return testAdminAuthorizationPolicy;
  if (key === "userDetailDto") return { name: "Test Admin", roles: ["iam:admin"] };
  return undefined;
}

export function addTestAdminAuthorizationMiddleware<E extends Env>(
  app: Hono<E>,
  roles: string[] = ["iam:admin"],
  actor?: { userId: number; username: string },
) {
  app.use("*", async (c, next) => {
    c.set("adminAuthorizationPolicy" as never, testAdminAuthorizationPolicy as never);
    c.set("userId" as never, (actor?.userId ?? c.get("userId" as never) ?? 1) as never);
    c.set("username" as never, (actor?.username ?? c.get("username" as never) ?? "admin") as never);
    const user = c.get("userDetailDto" as never) as Record<string, unknown> | undefined;
    c.set("userDetailDto" as never, { ...user, roles } as never);
    await next();
  });
}
