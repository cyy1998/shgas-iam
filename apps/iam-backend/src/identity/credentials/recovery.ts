import { createHash, randomUUID } from "node:crypto";
import { maskMobileForAudit } from "@backend/directory/domain/audit";
import { createAuthUserFacts } from "@backend/directory/user/auth-facts";
import {
  buildSmsCodeSendAudit,
  InvalidVerificationCodeError,
  type SmsChallengeRedisPort,
  type SmsChallengeService,
} from "@backend/identity/authentication/sms-challenge";
import type { createSubjectAccessSessionRevocation } from "@backend/identity/subject-access/session-kernel";
import { type AuditLogWriter, createAuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import { BadRequestError, CustomError } from "@backend/platform/runtime/errors";
import { SystemLogEvent } from "@backend/platform/runtime/logger";
import { pickObservabilityContext } from "@backend/platform/runtime/observability";
import type { SourceUnitOfWork } from "@backend/platform/unit-of-work";
import { AuthErrorCode, type PasswordResetResult, SMS_CODE_REGEX } from "@iam/contracts-auth";
import { SERVICE_UNAVAILABLE, TOO_MANY_REQUESTS } from "@iam/contracts-core/http";
import type { AuditLogInput, AuditRequestContext } from "@iam/contracts-directory/audit";
import type Redis from "ioredis";
import { type UserAuditTarget, userAuditTarget } from "../authentication/internal/user-audit-target";
import { assertStrongPassword, type UserPasswordHelper } from "./password-hasher";

interface AccountRecoveryUser {
  id: number;
  username: string;
  name?: string | null;
  subjectIdentifier: string;
  mobile: string | null;
}

type BoundRecoveryAccount = AccountRecoveryUser & { mobile: string };

interface RecoveryRequestOptions {
  requestContext?: AuditRequestContext;
}

interface RequestPasswordResetCodeUseCaseDeps {
  auditLogWriter: AuditLogWriter;
  resolveBoundAccount: ReturnType<typeof createBoundRecoveryAccountResolver>;
  issueSmsCode: SmsChallengeService["issue"];
}

export interface ResetPasswordUseCaseDeps {
  auditLogWriter: AuditLogWriter;
  resolveBoundAccount: ReturnType<typeof createBoundRecoveryAccountResolver>;
  logger: {
    warn: (data: object, message: string) => void;
    error: (data: object, message: string) => void;
  };
  invalidateSubjectAccess: (subjectIdentifier: string) => Promise<void>;
  revokeForPasswordReset: ReturnType<typeof createSubjectAccessSessionRevocation>["revokeForPasswordReset"];
  reserveSubmission: ReturnType<typeof createRecoveryRateLimit>["reserveSubmission"];
  hashUserPassword: UserPasswordHelper["hashUserPassword"];
  consumeSmsCode: SmsChallengeService["consume"];
  uow: SourceUnitOfWork;
}

interface ResetPasswordInput {
  code: string;
  newPassword: string;
  phoneNumber?: string;
  username: string;
}

export function createBoundRecoveryAccountResolver(
  getActiveUserByUsername: (username: string) => Promise<AccountRecoveryUser | null>,
) {
  async function resolveBoundAccount(username: string, phoneNumber?: string): Promise<BoundRecoveryAccount | null> {
    const user = await getActiveUserByUsername(username);
    if (!user?.mobile) return null;
    if (phoneNumber !== undefined && phoneNumber !== user.mobile && phoneNumber !== maskBoundMobile(user.mobile)) {
      return null;
    }
    return {
      id: user.id,
      username: user.username,
      name: user.name,
      subjectIdentifier: user.subjectIdentifier,
      mobile: user.mobile,
    };
  }

  return resolveBoundAccount;
}

function maskBoundMobile(mobile: string): string {
  if (mobile.length <= 7) {
    return mobile.replace(/.(?=.{2})/g, "*");
  }
  return `${mobile.slice(0, 3)}****${mobile.slice(-4)}`;
}

export function createRequestPasswordResetCodeUseCase(deps: RequestPasswordResetCodeUseCaseDeps) {
  async function execute(input: { username: string }, options: RecoveryRequestOptions = {}): Promise<void> {
    const account = await deps.resolveBoundAccount(input.username);
    if (!account) return;
    const phoneNumber = account.mobile;
    await deps.issueSmsCode({ purpose: "password_reset", userId: account.id, phone: phoneNumber });
    await deps.auditLogWriter.recordAuditLog({
      ...options.requestContext,
      ...buildSmsCodeSendAudit({ phoneNumber, usage: "password_reset", username: input.username }),
    });
  }

  return { execute };
}

export type RequestPasswordResetCodeUseCase = ReturnType<typeof createRequestPasswordResetCodeUseCase>;

export function createResetPasswordUseCase(deps: ResetPasswordUseCaseDeps) {
  async function verifyRecovery(input: ResetPasswordInput, options: RecoveryRequestOptions) {
    const releaseSlot = await deps.reserveSubmission(input.username);
    let failed = false;
    try {
      if (!SMS_CODE_REGEX.test(input.code)) throw new InvalidVerificationCodeError();
      assertStrongPassword(input.newPassword);

      const user = await deps.resolveBoundAccount(input.username, input.phoneNumber);
      if (!user) {
        failed = true;
        throw new InvalidVerificationCodeError();
      }
      const result = await deps.consumeSmsCode(
        { purpose: "password_reset", userId: user.id, phone: user.mobile },
        input.code,
      );
      if (result === "verified") return user;

      failed = true;
      await deps.auditLogWriter.recordAuditLog({
        ...options.requestContext,
        ...buildPasswordResetFailureAudit(user, user.mobile),
      });
      throw new InvalidVerificationCodeError();
    } finally {
      if (!failed) await releaseSlot();
    }
  }

  async function revokeSessions(
    user: BoundRecoveryAccount,
    options: RecoveryRequestOptions,
  ): Promise<PasswordResetResult> {
    const context = {
      ...pickObservabilityContext(options.requestContext),
      sourceApp: "auth-api",
      targetUserId: user.id,
    };
    const revocation = await deps.revokeForPasswordReset(user.subjectIdentifier);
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
      await deps.auditLogWriter.recordAuditLog({
        ...options.requestContext,
        ...buildPasswordResetRevocationAudit(user, details),
      });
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

  async function execute(
    input: ResetPasswordInput,
    options: RecoveryRequestOptions = {},
  ): Promise<PasswordResetResult> {
    if (!input.username || [...input.username].length > 64) throw new BadRequestError("用户名无效");
    const user = await verifyRecovery(input, options);
    const phoneNumber = user.mobile;
    const newPasswordHash = await deps.hashUserPassword(input.newPassword);
    await deps.uow.transaction(
      async (tx) => {
        if (!(await createAuthUserFacts(tx.db).resetPasswordForBoundMobile(user.id, phoneNumber, newPasswordHash))) {
          throw new InvalidVerificationCodeError();
        }
        const auditLogWriter = createAuditLogWriter({
          sourceApp: "auth-api",
          auditRepository: createAuditRepository(tx.db),
        });
        await auditLogWriter.recordAuditLog({
          ...options.requestContext,
          ...buildPasswordResetSuccessAudit(user, phoneNumber),
        });
        tx.afterCommit.bestEffort("subject_access.invalidate", () =>
          deps.invalidateSubjectAccess(user.subjectIdentifier),
        );
      },
      { observability: options.requestContext },
    );
    return await revokeSessions(user, options);
  }

  return { execute };
}

export type ResetPasswordUseCase = ReturnType<typeof createResetPasswordUseCase>;

function buildPasswordResetFailureAudit(user: UserAuditTarget, phoneNumber: string): AuditLogInput {
  return {
    action: "auth.password.reset",
    outcome: "failure",
    actorType: "anonymous",
    ...userAuditTarget(user),
    details: {
      phoneNumber: maskMobileForAudit(phoneNumber),
      reason: "invalid_verification_code",
    },
  };
}

function buildPasswordResetSuccessAudit(user: UserAuditTarget, phoneNumber: string): AuditLogInput {
  return {
    action: "auth.password.reset",
    outcome: "success",
    actorType: "anonymous",
    ...userAuditTarget(user),
    details: {
      phoneNumber: maskMobileForAudit(phoneNumber),
      passwordReset: true,
    },
  };
}

function buildPasswordResetRevocationAudit(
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
    ...userAuditTarget(user),
    details: { reason: "password_reset", ...details },
  };
}

const takeSlot = `
local time = redis.call("TIME")
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local window = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", now - window)
if redis.call("ZCARD", KEYS[1]) >= limit then
  local oldest = redis.call("ZRANGE", KEYS[1], 0, 0, "WITHSCORES")
  return tonumber(oldest[2]) + window - now
end
redis.call("ZADD", KEYS[1], now, ARGV[3])
redis.call("PEXPIRE", KEYS[1], window)
return 0
`;

function budgetUnavailable() {
  return new CustomError("账号恢复服务暂时不可用，请稍后重试", {
    code: AuthErrorCode.RecoveryUnavailable,
    httpStatus: SERVICE_UNAVAILABLE,
  });
}

class RecoveryRateLimitError extends CustomError {
  constructor(
    kind: "send" | "reset",
    public readonly retryAfterSeconds: number,
  ) {
    super(kind === "send" ? "短信请求过于频繁，请稍后重试" : "找回密码尝试过于频繁，请稍后重试", {
      code: kind === "send" ? AuthErrorCode.SmsSourceLimit : AuthErrorCode.RecoveryRateLimited,
      httpStatus: TOO_MANY_REQUESTS,
    });
  }
}

export function createRecoveryRateLimit(redis: SmsChallengeRedisPort & { zrem: Redis["zrem"] }) {
  async function take(kind: "send" | "reset", value: string, windowMs: number, limit: number) {
    const key = `account-recovery:${kind}:${createHash("sha256").update(value).digest("hex")}`;
    const attempt = randomUUID();
    const retry = await redis.eval(takeSlot, 1, key, windowMs, limit, attempt).catch(() => {
      throw budgetUnavailable();
    });
    if (typeof retry !== "number" || retry < 0) throw budgetUnavailable();
    if (retry > 0) throw new RecoveryRateLimitError(kind, Math.ceil(retry / 1000));
    return { key, attempt };
  }

  return {
    async enforceSendSource(ip?: string) {
      await take("send", ip ?? "unknown", 60_000, 20);
    },
    async reserveSubmission(username: string) {
      const { key, attempt } = await take("reset", username, 15 * 60_000, 10);
      // Each attempt releases only its own slot. If Redis is unavailable, the slot expires with the window.
      return async () => {
        await redis.zrem(key, attempt).catch(() => undefined);
      };
    },
  };
}
