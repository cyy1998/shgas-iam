import type { AdminAuditContext } from "@backend/directory/admin/audit";
import { getAuditRequestContext } from "@backend/platform/http/audit-request-context";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";
import { normalizeAuditActor } from "@iam/contracts-directory/audit";
import type { Context } from "hono";

export { type AdminAuditContext, adminAuditTransactionOptions } from "@backend/directory/admin/audit";

function getContextUserName(c: Context): string | null {
  const user = c.get("userDetailDto") as { name?: unknown } | undefined;
  return typeof user?.name === "string" && user.name.trim() ? user.name.trim() : null;
}

export function getAdminAuditRequestContext(
  c: Context,
): AuditRequestContext & Pick<AdminAuditContext, "principalSessionId"> {
  return {
    ...getAuditRequestContext(c, "iam-admin"),
    principalSessionId: c.get("principalSessionId") ?? null,
  };
}

export function getAdminAuditActor(c: Context) {
  return {
    ...normalizeAuditActor({
      actorType: "admin",
      actorUserId: c.get("userId") ?? null,
      actorUsername: c.get("username") ?? null,
      actorClientCode: null,
      actorSystemKey: null,
    }),
    actorName: getContextUserName(c),
  };
}

export function resolveAdminAuditContext(context?: unknown): AdminAuditContext {
  const auditContext = context as AdminAuditContext | undefined;
  if (auditContext?.actorType !== undefined) {
    return auditContext;
  }
  const hono = (context as { hono?: Context } | undefined)?.hono;
  if (!hono) {
    return {
      actorType: "system",
      actorSystemKey: "admin-api",
    };
  }
  return {
    ...getAdminAuditActor(hono),
    ...getAdminAuditRequestContext(hono),
  };
}
