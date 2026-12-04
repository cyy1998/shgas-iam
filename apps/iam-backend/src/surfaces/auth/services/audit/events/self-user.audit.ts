import { maskMobileForAudit } from "@backend/directory/domain/audit";
import type { AuditLogInput } from "@iam/contracts-directory/audit";

type UserAuditTarget = {
  id: number;
  username: string;
  name?: string | null;
};

export function buildSelfPasswordChangeFailureAudit(user: UserAuditTarget): AuditLogInput {
  return {
    action: "self.password.change",
    outcome: "failure",
    actorType: "user",
    actorUserId: user.id,
    actorUsername: user.username,
    targetType: "user",
    targetId: user.id,
    targetCode: user.username,
    targetName: user.name,
    details: {
      reason: "invalid_old_password",
    },
  };
}

export function buildSelfPasswordChangeSuccessAudit(user: UserAuditTarget): AuditLogInput {
  return {
    action: "self.password.change",
    outcome: "success",
    actorType: "user",
    actorUserId: user.id,
    actorUsername: user.username,
    targetType: "user",
    targetId: user.id,
    targetCode: user.username,
    targetName: user.name,
    details: {
      passwordChanged: true,
    },
  };
}

export function buildPasswordResetFailureAudit(user: UserAuditTarget, phoneNumber: string): AuditLogInput {
  return {
    action: "auth.password.reset",
    outcome: "failure",
    actorType: "anonymous",
    targetType: "user",
    targetId: user.id,
    targetCode: user.username,
    targetName: user.name,
    details: {
      phoneNumber: maskMobileForAudit(phoneNumber),
      reason: "invalid_verification_code",
    },
  };
}

export function buildPasswordResetSuccessAudit(user: UserAuditTarget, phoneNumber: string): AuditLogInput {
  return {
    action: "auth.password.reset",
    outcome: "success",
    actorType: "anonymous",
    targetType: "user",
    targetId: user.id,
    targetCode: user.username,
    targetName: user.name,
    details: {
      phoneNumber: maskMobileForAudit(phoneNumber),
      passwordReset: true,
    },
  };
}

export function buildPasswordResetRevocationAudit(
  user: UserAuditTarget,
  details: {
    revoked: number;
    failed: number;
    unknown: number;
    unfinished: number;
    captureFailed: boolean;
    batchUnconfirmed: boolean;
  },
): AuditLogInput {
  return {
    action: "auth.password.reset.revoke_sessions",
    outcome: details.captureFailed || details.batchUnconfirmed || details.unfinished > 0 ? "failure" : "success",
    actorType: "anonymous",
    targetType: "user",
    targetId: user.id,
    targetCode: user.username,
    targetName: user.name,
    details: { reason: "password_reset", ...details },
  };
}

export function buildMobileBindInvalidCodeAudit(userId: number, phoneNumber: string): AuditLogInput {
  return {
    action: "self.mobile.bind",
    outcome: "failure",
    actorType: "user",
    actorUserId: userId,
    targetType: "user",
    targetId: userId,
    targetCode: maskMobileForAudit(phoneNumber),
    details: {
      phoneNumber: maskMobileForAudit(phoneNumber),
      reason: "invalid_verification_code",
    },
  };
}

export function buildMobileBindSuccessAudit(userId: number, phoneNumber: string): AuditLogInput {
  return {
    action: "self.mobile.bind",
    outcome: "success",
    actorType: "user",
    actorUserId: userId,
    targetType: "user",
    targetId: userId,
    targetCode: maskMobileForAudit(phoneNumber),
    details: {
      phoneNumber: maskMobileForAudit(phoneNumber),
    },
  };
}
