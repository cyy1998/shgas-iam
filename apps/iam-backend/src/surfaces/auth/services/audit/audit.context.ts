import { getAuditRequestContext } from "@backend/platform/http/audit-request-context";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";
import type { Context } from "hono";

export function getApiAuditRequestContext(c: Context): AuditRequestContext {
  return getAuditRequestContext(c, "auth-api");
}
