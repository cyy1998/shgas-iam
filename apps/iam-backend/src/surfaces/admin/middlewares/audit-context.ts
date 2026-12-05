import { ADMIN_SYSTEM_AUDIT_ACTOR, type AdminAuditContext } from "@backend/directory/admin/audit";
import { getAuditRequestContext } from "@backend/platform/http/audit-request-context";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";
import { normalizeAuditActor } from "@iam/contracts-directory/audit";
import type { Context } from "hono";

function getContextUserName(c: Context): string | null {
  const user = c.get("userDetailDto") as { name?: unknown } | undefined;
  return typeof user?.name === "string" && user.name.trim() ? user.name.trim() : null;
}

export function getAdminAuditRequestContext(c: Context): AuditRequestContext & { principalSessionId: string | null } {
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

export function getAdminAuditContext(hono: Context): AdminAuditContext;
export function getAdminAuditContext(hono?: Context | null): AdminAuditContext | undefined;
export function getAdminAuditContext(hono?: Context | null): AdminAuditContext | undefined {
  return hono ? { ...getAdminAuditActor(hono), ...getAdminAuditRequestContext(hono) } : undefined;
}

export function resolveAdminAuditContext(context?: unknown): AdminAuditContext {
  const auditContext = context as AdminAuditContext | undefined;
  if (auditContext?.actorType !== undefined) {
    return auditContext;
  }
  const hono = (context as { hono?: Context } | undefined)?.hono;
  return getAdminAuditContext(hono) ?? { ...ADMIN_SYSTEM_AUDIT_ACTOR };
}
