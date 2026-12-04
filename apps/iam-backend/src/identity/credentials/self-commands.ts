import { maskMobileForAudit } from "@backend/directory/domain/audit";
import {
  InvalidMobileError,
  InvalidOldPasswordError,
  MobileAlreadyExistsError,
  type PublishedUserLoginProfile,
  UserNotFoundError,
  UserPasswordUnchangedError,
} from "@backend/directory/domain/user";
import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import { type AuthUserFacts, createAuthUserFacts } from "@backend/directory/user/auth-facts";
import {
  buildSmsCodeSendAudit,
  InvalidVerificationCodeError,
  type SmsChallengeRedisPort,
  type SmsChallengeService,
  SmsCooldownError,
  SmsUnavailableError,
} from "@backend/identity/authentication/sms-challenge";
import type { SubjectAccessLifecycle } from "@backend/identity/subject-access/lifecycle";
import type { DbTransaction } from "@backend/platform/db";
import { type AuditLogWriter, createAuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import { createSubjectAccessTransitionRepository } from "@backend/platform/db/subject-access-transition";
import type { SourceTx, SourceUnitOfWork } from "@backend/platform/unit-of-work";
import { UserStatus } from "@iam/contracts-core";
import type { AuditLogInput, AuditRequestContext } from "@iam/contracts-directory/audit";
import type { UserPasswordHelper } from "./password-hasher";

interface UserRequestOptions {
  requestContext?: AuditRequestContext;
}

export interface UserSelfCommandsDeps {
  userRepository: AuthUserFacts;
  getLoginProfileByUserId: (userId: number) => Promise<PublishedUserLoginProfile>;
  getMobileByUsername: (username: string) => Promise<string | null>;
  consumeBindingCode: UserMobileBinding["consumeBindingCode"];
  passwordHelper: UserPasswordHelper;
  revokeUserSessions: (input: {
    subjectIdentifier: string;
    reason: "user_disabled";
    onlySubjectAccessTransitionId: string;
  }) => Promise<unknown>;
  runSubjectAccessLifecycle: SubjectAccessLifecycle["run"];
  recordUserDocumentChange: (
    tx: SourceTx,
    change: Extract<UserDocumentSourceChange, { kind: "user" }>,
  ) => Promise<void>;
  uow: SourceUnitOfWork;
}

function bindSelfCommandTransaction(tx: SourceTx) {
  // The legacy transition repository still declares DbClient, although runMutation uses SQL only.
  return {
    userRepository: createAuthUserFacts(tx.db),
    auditLogWriter: createAuditLogWriter({ sourceApp: "auth-api", auditRepository: createAuditRepository(tx.db) }),
    runMutation: createSubjectAccessTransitionRepository(tx.db as DbTransaction).runMutation,
  };
}

export function createUserSelfCommands(deps: UserSelfCommandsDeps, bindTransaction = bindSelfCommandTransaction) {
  async function setPassword(
    username: string,
    oldPassword: string,
    newPassword: string,
    options: UserRequestOptions = {},
  ) {
    return await deps.uow.transaction(
      async (tx) => {
        const { userRepository, auditLogWriter } = bindTransaction(tx);
        const user = await userRepository.getUserByUsername(username);
        if (user === null) {
          throw new UserNotFoundError("用户名不存在");
        }
        if (oldPassword === newPassword) {
          throw new UserPasswordUnchangedError("旧密码与新密码相同");
        }
        const isMatch = await deps.passwordHelper.verifyUserPassword(user, oldPassword);
        if (!isMatch) {
          await auditLogWriter.recordAuditLog({
            ...options.requestContext,
            ...buildSelfPasswordChangeFailureAudit(user),
          });
          throw new InvalidOldPasswordError("旧密码错误");
        }
        deps.passwordHelper.assertStrongPassword(newPassword);
        const newPasswordHash = await deps.passwordHelper.hashUserPassword(newPassword);
        await userRepository.setPassword(user.id, newPasswordHash);
        await auditLogWriter.recordAuditLog({
          ...options.requestContext,
          ...buildSelfPasswordChangeSuccessAudit(user),
        });
        return true;
      },
      { observability: options.requestContext },
    );
  }

  async function checkPassword(username: string, inputPassword: string) {
    const user = await deps.userRepository.getUserByUsername(username);
    if (user === null) {
      throw new UserNotFoundError("用户不存在");
    }
    return await deps.passwordHelper.verifyUserPassword(user, inputPassword);
  }

  async function pauseEnabledUser(userId: number, options: UserRequestOptions = {}) {
    const existing = await deps.userRepository.getUserById(userId);
    if (existing === null) return null;

    return await deps.runSubjectAccessLifecycle({
      subjectIdentifier: existing.subjectIdentifier,
      disposition: "disabled",
      mutate: async (receipt) =>
        await deps.uow.transaction(
          async (tx) => {
            const { userRepository, runMutation } = bindTransaction(tx);
            return await runMutation(
              receipt,
              async () => {
                const updatedUser = await userRepository.updateEnabledUserStatus(userId, UserStatus.Pause);
                if (updatedUser === null) return null;

                await deps.recordUserDocumentChange(tx, { kind: "user", userId });
                return updatedUser;
              },
              () => "disabled",
            );
          },
          { observability: options.requestContext },
        ),
      revokeSessions: async (_result, context) => {
        await deps.revokeUserSessions({
          subjectIdentifier: existing.subjectIdentifier,
          reason: "user_disabled",
          onlySubjectAccessTransitionId: context.invalidatedSubjectAccessTransitionId,
        });
      },
      observability: {
        requestId: options.requestContext?.requestId ?? undefined,
        traceId: options.requestContext?.traceId ?? undefined,
      },
    });
  }

  async function setMobile(userId: number, inputPhoneNumber: string, code: string, options: UserRequestOptions = {}) {
    const phoneNumber = inputPhoneNumber.trim();
    await deps.consumeBindingCode(userId, phoneNumber, code, options);
    await deps.uow.transaction(
      async (tx) => {
        const { userRepository, auditLogWriter } = bindTransaction(tx);
        const updated = await userRepository.setMobile(userId, phoneNumber);
        if (updated === null) throw new UserNotFoundError("用户不存在或未启用");
        await auditLogWriter.recordAuditLog({
          ...options.requestContext,
          ...buildMobileBindSuccessAudit(userId, phoneNumber),
        });
        await deps.recordUserDocumentChange(tx, { kind: "user", userId: updated.id });
      },
      { observability: options.requestContext },
    );
    return true;
  }

  async function getUserMobileByUsername(username: string): Promise<string | null> {
    try {
      return await deps.getMobileByUsername(username);
    } catch (error) {
      // A missing published Profile does not prove the account is absent.
      if (
        error instanceof UserNotFoundError &&
        (await deps.userRepository.findUserIdentityByUsername(username)) === null
      )
        return null;
      throw error;
    }
  }

  return {
    setPassword,
    checkPassword,
    getActiveUserById: deps.userRepository.getUserById,
    getActiveUserBySubjectIdentifier: deps.userRepository.getUserBySubjectIdentifier,
    getActiveUserByMobile: deps.userRepository.getUserByMobile,
    getActiveUserByUsername: deps.userRepository.getUserByUsername,
    getActiveUserByWxId: deps.userRepository.getUserByWxId,
    pauseEnabledUser,
    setMobile,
    getLoginProfileById: deps.getLoginProfileByUserId,
    getUserMobileByUsername,
  };
}

export type UserSelfCommands = ReturnType<typeof createUserSelfCommands>;

export interface UserMobileBindingDeps {
  isMobileRegisteredByOtherUser: AuthUserFacts["isMobileRegisteredByOtherUser"];
  smsChallenge: SmsChallengeService;
  checkValidPhoneNumber: (phone: string) => boolean;
  redis: SmsChallengeRedisPort;
  auditLogWriter: AuditLogWriter;
}

const SUBJECT_WINDOW_SECONDS = 600;
const SUBJECT_SEND_LIMIT = 10;
const acquireSubjectBudget = `
local count = tonumber(redis.call("GET", KEYS[1]) or "0")
if count >= tonumber(ARGV[1]) then
  return math.max(1, redis.call("TTL", KEYS[1]))
end
if redis.call("INCR", KEYS[1]) == 1 then
  redis.call("EXPIRE", KEYS[1], ARGV[2])
end
return 0
`;

export function createUserMobileBinding(deps: UserMobileBindingDeps) {
  async function sendBindingCode(userId: number, inputPhoneNumber: string, options: UserRequestOptions = {}) {
    const phone = inputPhoneNumber.trim();
    if (!deps.checkValidPhoneNumber(phone)) throw new InvalidMobileError("无效手机号");
    const wait = await deps.redis
      .eval(acquireSubjectBudget, 1, `sms-bind-send:subject:${userId}`, SUBJECT_SEND_LIMIT, SUBJECT_WINDOW_SECONDS)
      .catch(() => {
        throw new SmsUnavailableError();
      });
    if (typeof wait !== "number") throw new SmsUnavailableError();
    if (wait > 0) throw new SmsCooldownError(wait);
    if (await deps.isMobileRegisteredByOtherUser(phone, userId)) {
      throw new MobileAlreadyExistsError("手机号已存在");
    }

    const result = await deps.smsChallenge.issue({ purpose: "bind_mobile", userId, phone });
    await deps.auditLogWriter.recordAuditLog({
      ...options.requestContext,
      ...buildSmsCodeSendAudit({ phoneNumber: phone, usage: "bind_mobile" }),
      actorType: "user",
      actorUserId: userId,
    });
    return result;
  }

  async function consumeBindingCode(
    userId: number,
    phoneNumber: string,
    code: string,
    options: UserRequestOptions = {},
  ) {
    if (!deps.checkValidPhoneNumber(phoneNumber)) {
      throw new InvalidMobileError("无效手机号");
    }
    const result = await deps.smsChallenge.consume({ purpose: "bind_mobile", userId, phone: phoneNumber }, code);
    if (result !== "verified") {
      await deps.auditLogWriter.recordAuditLog({
        ...options.requestContext,
        ...buildMobileBindInvalidCodeAudit(userId, phoneNumber),
      });
      throw new InvalidVerificationCodeError("验证码错误");
    }
  }

  return { sendBindingCode, consumeBindingCode };
}

export type UserMobileBinding = ReturnType<typeof createUserMobileBinding>;

type UserAuditTarget = {
  id: number;
  username: string;
  name?: string | null;
};

function buildSelfPasswordChangeFailureAudit(user: UserAuditTarget): AuditLogInput {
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

function buildSelfPasswordChangeSuccessAudit(user: UserAuditTarget): AuditLogInput {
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

function buildMobileBindInvalidCodeAudit(userId: number, phoneNumber: string): AuditLogInput {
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

function buildMobileBindSuccessAudit(userId: number, phoneNumber: string): AuditLogInput {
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
