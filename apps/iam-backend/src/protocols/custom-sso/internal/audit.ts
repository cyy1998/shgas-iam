import { AuditActions } from "@iam/contracts-directory";
import type { AuditLogInput, AuditRequestContext } from "@iam/contracts-directory/audit";

export function buildIndependentLoginSuccessAudit(subjectIdentifier: string, clientCode: string): AuditLogInput {
  return {
    action: AuditActions["auth.login.local"],
    outcome: "success",
    // The protocol records delivery using its stable subject reference.
    actorType: "system",
    actorSystemKey: "protocol:custom-sso",
    targetType: "subject",
    targetId: null,
    targetCode: subjectIdentifier,
    details: {
      clientCode,
      loginType: "local",
      mode: "independent",
    },
  };
}

export function withRequestContext(context: AuditRequestContext | undefined, input: AuditLogInput): AuditLogInput {
  return context ? { ...context, ...input } : input;
}
