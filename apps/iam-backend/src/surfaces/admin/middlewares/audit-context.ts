import { getAuditRequestContext } from "@backend/platform/http/audit-request-context";
import type { AdminAuditContext } from "@backend/platform/runtime/audit";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";
import { normalizeAuditActor } from "@iam/contracts-directory/audit";
import type { Context } from "hono";
import type { AdminAuthenticatedActor, AdminBindings } from "./admin-bindings";

export function createAdminAuditContext(
  actor: AdminAuthenticatedActor,
  requestContext?: AuditRequestContext,
): AdminAuditContext {
  return {
    ...normalizeAuditActor({
      actorType: "admin",
      actorUserId: actor.userId,
      actorUsername: actor.username,
      actorClientCode: null,
      actorSystemKey: null,
    }),
    actorName: actor.name,
    ...requestContext,
    principalSessionId: actor.principalSessionId,
  };
}

export function createAdminAuditContextFromHono(
  c: Context<AdminBindings>,
  actor: AdminAuthenticatedActor,
): AdminAuditContext {
  return createAdminAuditContext(actor, getAuditRequestContext(c, "iam-admin"));
}

export function toAdminDelegationAuditOptions(auditContext: AdminAuditContext) {
  const {
    actorType,
    actorUserId,
    actorUsername,
    actorClientCode,
    actorSystemKey,
    actorName,
    sourceApp,
    requestId,
    traceId,
    ip,
    userAgent,
    route,
    method,
    principalSessionId,
  } = auditContext;
  return {
    actionPrefix: "admin" as const,
    actor: { actorType, actorUserId, actorUsername, actorClientCode, actorSystemKey, actorName },
    requestContext: { sourceApp, requestId, traceId, ip, userAgent, route, method, principalSessionId },
  };
}
