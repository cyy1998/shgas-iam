import { withAuditRequestContext } from "@backend/platform/http/audit-request-context";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { SystemLogEvent } from "@backend/platform/runtime/logger";
import { pickObservabilityContext } from "@backend/platform/runtime/observability";
import type { BoundRecoveryAccount } from "@backend/surfaces/auth/services/account-recovery/account-recovery.type";
import {
  buildPasswordResetFailureAudit,
  buildPasswordResetRevocationAudit,
  buildPasswordResetSuccessAudit,
} from "@backend/surfaces/auth/services/audit/events/self-user.audit";
import { InvalidVerificationCodeError } from "@backend/surfaces/auth/services/mobile/mobile.error";
import { type PasswordResetResult, SMS_CODE_REGEX } from "@iam/contracts-auth";
import type { ResetPasswordUseCaseDeps } from "./reset-password.port";
import type { ResetPasswordInput, ResetPasswordOptions } from "./reset-password.type";

export function createResetPasswordUseCase(deps: ResetPasswordUseCaseDeps) {
  async function verifyRecovery(input: ResetPasswordInput, options: ResetPasswordOptions) {
    const releaseSlot = await deps.recoveryRateLimit.reserveSubmission(input.username);
    let failed = false;
    try {
      if (!SMS_CODE_REGEX.test(input.code)) throw new InvalidVerificationCodeError();
      deps.passwordHasher.assertStrongPassword(input.newPassword);

      const user = await deps.boundMobileResolver.resolveBoundAccount(input.username, input.phoneNumber);
      if (!user) {
        failed = true;
        throw new InvalidVerificationCodeError();
      }
      const result = await deps.smsChallenge.consume(
        { purpose: "password_reset", userId: user.id, phone: user.mobile },
        input.code,
      );
      if (result === "verified") return user;

      failed = true;
      await deps.auditLogWriter.recordAuditLog(
        withAuditRequestContext(options.requestContext, buildPasswordResetFailureAudit(user, user.mobile)),
      );
      throw new InvalidVerificationCodeError();
    } finally {
      if (!failed) await releaseSlot();
    }
  }

  async function revokeSessions(
    user: BoundRecoveryAccount,
    options: ResetPasswordOptions,
  ): Promise<PasswordResetResult> {
    const context = {
      ...pickObservabilityContext(options.requestContext),
      sourceApp: "auth-api",
      targetUserId: user.id,
    };
    const revocation = await deps.sessionRevocation.revokeForPasswordReset(user.subjectIdentifier);
    const batch = revocation.status === "completed" ? revocation.batch : undefined;
    const details = {
      revoked: batch ? batch.userSessionsTerminated + batch.clientSessionsTerminated : 0,
      failed: batch?.results.filter(({ status }) => status === "failed").length ?? 0,
      unknown: batch?.results.filter(({ status }) => status === "unknown").length ?? 0,
      unfinished: batch?.unfinished.length ?? 0,
      captureFailed: revocation.status === "capture_failed",
      batchUnconfirmed: revocation.status === "execution_unconfirmed",
    };
    const incomplete = details.captureFailed || details.batchUnconfirmed || details.unfinished > 0;
    if (incomplete) {
      deps.logger.warn(
        { ...context, ...details, event: SystemLogEvent.PasswordResetRevocationUnconfirmed },
        "password reset session revocation unconfirmed",
      );
    }

    let revocationAudit: PasswordResetResult["revocationAudit"] = "recorded";
    try {
      await deps.auditLogWriter.recordAuditLog(
        withAuditRequestContext(options.requestContext, buildPasswordResetRevocationAudit(user, details)),
      );
    } catch {
      const effectMayHaveOccurred = details.unknown > 0 || details.batchUnconfirmed;
      const afterEffect = details.revoked > 0 || effectMayHaveOccurred;
      revocationAudit = afterEffect ? "failed_after_effect" : "failed";
      deps.logger.error(
        {
          ...context,
          ...details,
          changed: details.revoked > 0,
          effectMayHaveOccurred,
          event: afterEffect
            ? SystemLogEvent.PasswordResetRevocationAuditFailedAfterEffect
            : SystemLogEvent.PasswordResetRevocationAuditFailed,
        },
        "password reset session revocation audit failed",
      );
    }
    return { passwordReset: true, sessionRevocation: incomplete ? "incomplete" : "complete", revocationAudit };
  }

  async function execute(input: ResetPasswordInput, options: ResetPasswordOptions = {}): Promise<PasswordResetResult> {
    if (!input.username || [...input.username].length > 64) throw new BadRequestError("用户名无效");
    const user = await verifyRecovery(input, options);
    const phoneNumber = user.mobile;
    const newPasswordHash = await deps.passwordHasher.hashUserPassword(input.newPassword);
    await deps.uow.transaction(
      async (tx) => {
        if (!(await tx.userWriter.resetPasswordForBoundMobile(user.id, phoneNumber, newPasswordHash))) {
          throw new InvalidVerificationCodeError();
        }
        await tx.auditLogWriter.recordAuditLog(
          withAuditRequestContext(options.requestContext, buildPasswordResetSuccessAudit(user, phoneNumber)),
        );
      },
      { observability: options.requestContext },
    );
    return await revokeSessions(user, options);
  }

  return { execute };
}

export type ResetPasswordUseCase = ReturnType<typeof createResetPasswordUseCase>;
