import { getAuditRequestContext } from "@backend/platform/http/audit-request-context";
import type { AuditLogInput, AuditRequestContext } from "@iam/contracts-directory/audit";
import { normalizeAuditActor } from "@iam/contracts-directory/audit";
import type { Context } from "hono";

export type InternalAuditActor = Pick<
  AuditLogInput,
  "actorType" | "actorUserId" | "actorUsername" | "actorClientCode" | "actorSystemKey"
>;

export function getApiAuditRequestContext(c: Context): AuditRequestContext {
  return getAuditRequestContext(c, "iam");
}

export function getInternalAuditActor(c: Context) {
  const clientCode = c.get("clientCode") as string | undefined;
  return normalizeAuditActor(
    clientCode
      ? {
          actorType: "client",
          actorUserId: null,
          actorUsername: null,
          actorClientCode: clientCode,
          actorSystemKey: null,
        }
      : {
          actorType: "system",
          actorUserId: null,
          actorUsername: null,
          actorClientCode: null,
          actorSystemKey: "api:internal",
        },
  );
}
