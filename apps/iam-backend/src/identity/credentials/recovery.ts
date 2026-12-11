import { createHash, randomUUID } from "node:crypto";
import { maskMobileForAudit } from "@backend/directory/domain/audit";
import { InvalidMobileError, UserNotFoundError } from "@backend/directory/domain/user";
import { createAuthUserFacts } from "@backend/directory/user/auth-facts";
import type { HumanVerification, HumanVerificationEvidence } from "@backend/identity/authentication/human-verification";
import {
  buildSmsCodeSendAudit,
  InvalidVerificationCodeError,
  isValidMobileNumber,
  type SmsChallengeRedisPort,
  type SmsChallengeService,
} from "@backend/identity/authentication/sms-challenge";
import type { createSubjectAccessSessionRevocation } from "@backend/identity/subject-access";
import { type AuditLogWriter, createAuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import { BadRequestError, CustomError } from "@backend/platform/runtime/errors";
import { SystemLogEvent } from "@backend/platform/runtime/logger";
import { pickObservabilityContext } from "@backend/platform/runtime/observability";
import type { SourceUnitOfWork } from "@backend/platform/unit-of-work";
import { AuthErrorCode, type PasswordResetResult, type PublicSmsUsage, SMS_CODE_REGEX } from "@iam/contracts-auth";
import { INTERNAL_SERVER_ERROR, SERVICE_UNAVAILABLE, TOO_MANY_REQUESTS } from "@iam/contracts-core/http";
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

interface PublicCredentialOperationsDeps {
  auditLogWriter: AuditLogWriter;
  humanVerification: Pick<HumanVerification, "verifySmsSend" | "verifyMaskedMobileLookup" | "verifyPasswordReset">;
  users: {
    getUserByUsername: (username: string) => Promise<AccountRecoveryUser | null>;
    getUserByMobile: (mobile: string) => Promise<{ id: number } | null>;
    findUserIdentityByUsername: (username: string) => Promise<{ id: number } | null>;
  };
  getPublishedMobileByUsername: (username: string) => Promise<string | null>;
  logger: {
    warn: (data: object, message: string) => void;
    error: (data: object, message: string) => void;
  };
  readSmsPolicy: () => Promise<{ cooldownSeconds: number }>;
  checkLoginSmsSource: (ip?: string) => Promise<void>;
  redis: SmsChallengeRedisPort & Pick<Redis, "zrem">;
  invalidateSubjectAccess: (subjectIdentifier: string) => Promise<void>;
  revokeForPasswordReset: ReturnType<typeof createSubjectAccessSessionRevocation>["revokeForPasswordReset"];
  hashUserPassword: UserPasswordHelper["hashUserPassword"];
  smsChallenge: SmsChallengeService;
  uow: SourceUnitOfWork;
}

interface SendSmsInput extends HumanVerificationEvidence {
  usage: PublicSmsUsage;
  username?: string;
  phoneNumber?: string;
}

interface ResetPasswordInput extends HumanVerificationEvidence {
  code: string;
  newPassword: string;
  phoneNumber?: string;
  username: string;
}

function maskMobile(mobile: string): string {
  if (mobile.length <= 7) return mobile.replace(/.(?=.{2})/g, "*");
  return `${mobile.slice(0, 3)}****${mobile.slice(-4)}`;
}

function requireRecoveryUsername(username?: string): string {
  if (!username || [...username].length > 64) throw new BadRequestError("用户名无效");
  return username;
}

function requireLoginMobile(phoneNumber?: string): string {
  if (!phoneNumber) throw new BadRequestError("手机号不能为空");
  const phone = phoneNumber.trim();
  if (!isValidMobileNumber(phone)) throw new InvalidMobileError("无效手机号");
  return phone;
}

export function createPublicCredentialOperations(deps: PublicCredentialOperationsDeps) {
  async function resolveBoundAccount(username: string, phoneNumber?: string): Promise<BoundRecoveryAccount | null> {
    const user = await deps.users.getUserByUsername(username);
    if (!user?.mobile) return null;
    if (phoneNumber !== undefined && phoneNumber !== user.mobile && phoneNumber !== maskMobile(user.mobile)) {
      return null;
    }
    const { id, name, subjectIdentifier, mobile } = user;
    return { id, name, subjectIdentifier, mobile, username: user.username };
  }

  async function findLoginRecipient(mobile: string) {
    const user = await deps.users.getUserByMobile(mobile);
    return user && { id: user.id, mobile };
  }

  async function maskedMobile(
    username: string,
    evidence: HumanVerificationEvidence,
    { requestContext }: RecoveryRequestOptions = {},
  ) {
    await deps.humanVerification.verifyMaskedMobileLookup(username, evidence, requestContext);
    try {
      const mobile = await deps.getPublishedMobileByUsername(username);
      return mobile === null ? null : maskMobile(mobile);
    } catch (error) {
      // An existing identity can be missing its published profile.
      if (error instanceof UserNotFoundError && (await deps.users.findUserIdentityByUsername(username)) === null) {
        return null;
      }
      throw error;
    }
  }

  async function sendSms(input: SendSmsInput, { requestContext }: RecoveryRequestOptions = {}) {
    await deps.humanVerification.verifySmsSend(input, requestContext);
    const { cooldownSeconds } = await deps.readSmsPolicy();
    const { usage, username } = input;
    const source = requestContext?.ip ?? undefined;
    const target =
      usage === "password_reset" ? requireRecoveryUsername(username) : requireLoginMobile(input.phoneNumber);
    if (usage === "password_reset") {
      await takeRecoverySlot("send", source ?? "unknown", 60_000, 20);
    } else {
      await deps.checkLoginSmsSource(source);
    }

    try {
      const recipient =
        usage === "password_reset" ? await resolveBoundAccount(target) : await findLoginRecipient(target);
      if (recipient) {
        const { id: userId, mobile: phone } = recipient;
        await deps.smsChallenge.issue({ purpose: usage, userId, phone });
        await deps.auditLogWriter.recordAuditLog({
          ...requestContext,
          ...buildSmsCodeSendAudit({ phoneNumber: phone, usage, username }),
        });
      }
    } catch (error) {
      if (!(error instanceof CustomError) || error.httpStatus >= INTERNAL_SERVER_ERROR) {
        deps.logger.warn(
          {
            ...pickObservabilityContext(requestContext),
            event: SystemLogEvent.PublicSmsDeliveryUnconfirmed,
            usage,
            code: error instanceof CustomError ? error.code : undefined,
          },
          "public SMS delivery unconfirmed",
        );
      }
    }
    // Every accepted request reports the same policy wait, regardless of delivery.
    return { retryAfterSeconds: cooldownSeconds };
  }

  async function verifyRecovery(input: ResetPasswordInput, options: RecoveryRequestOptions) {
    const { key, attempt } = await takeRecoverySlot("reset", input.username, 15 * 60_000, 10);
    let failed = false;
    try {
      if (!SMS_CODE_REGEX.test(input.code)) throw new InvalidVerificationCodeError();
      assertStrongPassword(input.newPassword);

      const user = await resolveBoundAccount(input.username, input.phoneNumber);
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
      await deps.auditLogWriter.recordAuditLog({
        ...options.requestContext,
        ...buildPasswordResetFailureAudit(user, user.mobile),
      });
      throw new InvalidVerificationCodeError();
    } finally {
      // Release only this attempt. If Redis is unavailable, the slot expires with the window.
      if (!failed) await deps.redis.zrem(key, attempt).catch(() => undefined);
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

  async function resetPassword(
    input: ResetPasswordInput,
    options: RecoveryRequestOptions = {},
  ): Promise<PasswordResetResult> {
    await deps.humanVerification.verifyPasswordReset(input.username, input, options.requestContext);
    requireRecoveryUsername(input.username);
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

  async function takeRecoverySlot(kind: "send" | "reset", value: string, windowMs: number, limit: number) {
    const key = `account-recovery:${kind}:${createHash("sha256").update(value).digest("hex")}`;
    const attempt = randomUUID();
    const retry = await deps.redis.eval(takeSlot, 1, key, windowMs, limit, attempt).catch(() => {
      throw budgetUnavailable();
    });
    if (typeof retry !== "number" || retry < 0) throw budgetUnavailable();
    if (retry > 0) throw new RecoveryRateLimitError(kind, Math.ceil(retry / 1000));
    return { key, attempt };
  }

  return { sendSms, maskedMobile, resetPassword };
}

export type PublicCredentialOperations = ReturnType<typeof createPublicCredentialOperations>;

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
