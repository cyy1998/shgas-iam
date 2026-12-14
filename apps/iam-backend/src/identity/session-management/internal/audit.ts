import type { AdminAuditContext } from "@backend/platform/runtime/audit";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import type {
  AdminLoginRestrictionReleaseResult,
  AdminLoginRestrictionTriggerMethodValue,
  AdminSessionRevokeInput,
  AdminSessionRevokeResult,
} from "../admin-schema";
import { AdminLoginRestrictionCause, AdminLoginRestrictionTriggerMethod } from "../admin-schema";

export function buildAdminSessionRevokeAudit(
  {
    target,
    result,
    protectedSession,
  }: AdminSessionRevokeInput & {
    result: AdminSessionRevokeResult;
    protectedSession: boolean;
  },
  auditContext: AdminAuditContext,
): AuditLogInput {
  const fields = {
    ...toSafeAdminSessionManagementAuditContext(auditContext),
    outcome: protectedSession ? ("failure" as const) : ("success" as const),
    details: {
      changed: result.changed,
      ...result.result,
      ...(protectedSession ? { currentPrincipalSessionProtected: true } : {}),
    },
  };
  if (target.type === "user") {
    return { ...fields, action: "admin.session.revoke_user", targetType: "user", targetId: target.userId };
  }
  return {
    ...fields,
    action: "admin.session.revoke",
    targetType: target.type === "session" ? "principal_session" : "client_session",
    targetCode: target.type === "session" ? target.principalSessionId : target.clientSessionId,
  };
}

export interface BuildAdminLoginRestrictionReleaseAuditInput {
  userId: number;
  outcome: "success";
  result: AdminLoginRestrictionReleaseResult;
  triggerMethod: AdminLoginRestrictionTriggerMethodValue | null;
}

export function buildAdminLoginRestrictionReleaseAudit(
  input: BuildAdminLoginRestrictionReleaseAuditInput,
  auditContext: AdminAuditContext,
): AuditLogInput {
  return {
    ...toSafeAdminSessionManagementAuditContext(auditContext),
    action: "admin.login_restriction.release",
    outcome: input.outcome,
    targetType: "user",
    targetId: input.userId,
    details: {
      cause: AdminLoginRestrictionCause.TooManyLoginFailures,
      triggerMethod: input.triggerMethod ?? AdminLoginRestrictionTriggerMethod.Unknown,
      changed: input.result.changed,
      failureStateCleared: input.result.result.failureStateCleared,
    },
  };
}

function toSafeAdminSessionManagementAuditContext(auditContext: AdminAuditContext) {
  const {
    action: _action,
    details: _details,
    outcome: _outcome,
    principalSessionId: _principalSessionId,
    targetCode: _targetCode,
    targetId: _targetId,
    targetName: _targetName,
    targetType: _targetType,
    ...safeContext
  } = auditContext;
  return safeContext;
}
