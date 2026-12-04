import { normalizeSessionOrigin } from "@backend/identity/session-kernel";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";

export type { SessionOrigin } from "@backend/identity/session-kernel";

export function toSessionOrigin(requestContext: Pick<AuditRequestContext, "ip" | "userAgent"> | null | undefined) {
  return normalizeSessionOrigin(requestContext);
}
