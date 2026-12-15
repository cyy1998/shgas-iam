import { normalizeSessionOrigin } from "@backend/identity/session-kernel/core";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";

export function toSessionOrigin(requestContext: Pick<AuditRequestContext, "ip" | "userAgent"> | null | undefined) {
  return normalizeSessionOrigin(requestContext);
}
