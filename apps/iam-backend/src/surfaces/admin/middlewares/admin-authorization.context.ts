import type {
  AdminAuthorizationActor,
  AdminAuthorizationPolicy,
  AdminOperationAuthorization,
  AdminOperationId,
  AdminOperationInput,
} from "@backend/directory/authorization/admin";
import { AuthzForbiddenError } from "@backend/platform/runtime/errors";
import type { Context, Next } from "hono";

const operationAuthorizationsByContext = new WeakMap<Context, Map<AdminOperationId, AdminOperationAuthorization>>();

export function getAdminAuthorizationContext(c: Context): {
  actor: AdminAuthorizationActor;
  policy: AdminAuthorizationPolicy;
} {
  const policy = c.get("adminAuthorizationPolicy" as never) as AdminAuthorizationPolicy | undefined;
  const user = c.get("userDetailDto" as never) as { roles?: unknown } | undefined;
  const userId = c.get("userId" as never) as unknown;
  const username = c.get("username" as never) as unknown;
  if (
    !policy ||
    !user ||
    !Array.isArray(user.roles) ||
    !user.roles.every((role) => typeof role === "string") ||
    typeof userId !== "number" ||
    typeof username !== "string"
  ) {
    throw new AuthzForbiddenError("无管理端操作权限");
  }
  return {
    actor: { userId, username, roles: user.roles },
    policy,
  };
}

export function createAdminAuthorizationContextHandler(policy: AdminAuthorizationPolicy) {
  return async function adminAuthorizationContextHandler(c: Context, next: Next) {
    c.set("adminAuthorizationPolicy" as never, policy as never);
    return await next();
  };
}

export async function authorizeAdminOperationForContext(
  c: Context,
  input: AdminOperationInput & {
    operationId: AdminOperationId;
  },
) {
  const { actor, policy } = getAdminAuthorizationContext(c);
  const authorizationInput = { ...input, actor };
  let authorizations = operationAuthorizationsByContext.get(c);
  const cached = authorizations?.get(input.operationId);
  if (cached) {
    policy.assertOperationInputAllowed(authorizationInput);
    return { actor, policy, ...cached };
  }

  const authorization = await policy.assertOperationAllowed(authorizationInput);
  authorizations ??= new Map();
  authorizations.set(input.operationId, authorization);
  operationAuthorizationsByContext.set(c, authorizations);
  return { actor, policy, ...authorization };
}

export async function resolveAdminUserAuthorizationForContext(c: Context, operationId: AdminOperationId) {
  const { actor, policy, hrAdministrationScope } = await authorizeAdminOperationForContext(c, {
    operationId,
    operationInput: undefined,
  });
  return await policy.getUserAuthorization(actor, hrAdministrationScope);
}

export async function resolveAdminEmploymentAuthorizationForContext(c: Context, operationId: AdminOperationId) {
  const { actor, policy, hrAdministrationScope } = await authorizeAdminOperationForContext(c, {
    operationId,
    operationInput: undefined,
  });
  return await policy.getEmploymentAuthorization(actor, hrAdministrationScope);
}

export async function resolveAdminOrganizationResponsibilityAuthorizationForContext(
  c: Context,
  operationId: AdminOperationId,
) {
  const { actor, policy, hrAdministrationScope } = await authorizeAdminOperationForContext(c, {
    operationId,
    operationInput: undefined,
  });
  return await policy.getOrganizationResponsibilityAuthorization(actor, hrAdministrationScope);
}
