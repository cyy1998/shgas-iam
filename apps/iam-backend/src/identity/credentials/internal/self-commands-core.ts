import { maskMobileForAudit } from "@backend/directory/domain/audit";
import {
  InvalidMobileError,
  InvalidOldPasswordError,
  MobileAlreadyExistsError,
  UserNotFoundError,
  UserPasswordUnchangedError,
} from "@backend/directory/domain/user";
import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import {
  buildSmsCodeSendAudit,
  InvalidVerificationCodeError,
  isValidMobileNumber,
  type SmsChallengeService,
  SmsCooldownError,
  SmsUnavailableError,
} from "@backend/identity/authentication/sms-challenge";
import type { UnitOfWorkPort } from "@backend/platform/unit-of-work";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import { type UserAuditTarget, userAuditTarget } from "../../authentication/user-audit-target";
import type { UserPasswordHelper } from "../password-hasher";
import type { AcquireSubjectBudget, CredentialAuditWriter, CredentialRequestOptions } from "./ports";

export interface SelfPasswordChangeAccount {
  id: number;
  username: string;
  name?: string | null;
  password: string | null;
}

interface SelfCommandParticipants {
  userRepository: {
    compareAndSetPassword(userId: number, expectedHash: string, newHash: string): Promise<{ id: number } | null>;
    getActivePasswordHashByUserId(userId: number): Promise<{ password: string | null } | null>;
    setMobile(userId: number, mobile: string): Promise<{ id: number } | null>;
  };
  auditLogWriter: CredentialAuditWriter;
  recordUserDocumentChange(change: Extract<UserDocumentSourceChange, { kind: "user" }>): Promise<void>;
}

export interface SelfCommandsCoreDeps {
  auditLogWriter: CredentialAuditWriter;
  userRepository: {
    getUserByUsername(username: string): Promise<SelfPasswordChangeAccount | null>;
    isMobileRegisteredByOtherUser(mobile: string, userId: number): Promise<boolean>;
  };
  smsChallenge: SmsChallengeService;
  acquireSubjectBudget: AcquireSubjectBudget;
  passwordHelper: UserPasswordHelper;
  uow: UnitOfWorkPort<SelfCommandParticipants>;
}

export function createSelfCommandsCore(deps: SelfCommandsCoreDeps) {
  async function setPassword(
    target: string | SelfPasswordChangeAccount,
    oldPassword: string,
    newPassword: string,
    options: CredentialRequestOptions = {},
  ) {
    const user = typeof target === "string" ? await deps.userRepository.getUserByUsername(target) : target;
    if (user === null) {
      throw new UserNotFoundError("用户名不存在");
    }
    if (oldPassword === newPassword) {
      throw new UserPasswordUnchangedError("旧密码与新密码相同");
    }
    const isMatch = await deps.passwordHelper.verifyUserPassword(user, oldPassword);
    if (!isMatch || user.password === null) {
      await deps.auditLogWriter.recordAuditLog({
        ...options.requestContext,
        ...buildSelfPasswordChangeFailureAudit(user),
      });
      throw new InvalidOldPasswordError("旧密码错误");
    }
    deps.passwordHelper.assertStrongPassword(newPassword);
    const expectedPasswordHash = user.password;
    const newPasswordHash = await deps.passwordHelper.hashUserPassword(newPassword);
    const outcome = await deps.uow.transaction(
      async (tx) => {
        const { userRepository, auditLogWriter } = tx;
        const updated = await userRepository.compareAndSetPassword(user.id, expectedPasswordHash, newPasswordHash);
        if (updated === null) {
          const current = await userRepository.getActivePasswordHashByUserId(user.id);
          if (current === null) {
            throw new UserNotFoundError("用户不存在或未启用");
          }
          return "password_changed" as const;
        }
        await auditLogWriter.recordAuditLog({
          ...options.requestContext,
          ...buildSelfPasswordChangeSuccessAudit(user),
        });
        return "updated" as const;
      },
      { observability: options.requestContext },
    );
    if (outcome === "password_changed") {
      await deps.auditLogWriter.recordAuditLog({
        ...options.requestContext,
        ...buildSelfPasswordChangeFailureAudit(user),
      });
      throw new InvalidOldPasswordError("旧密码错误");
    }
    return true;
  }

  async function setMobile(
    userId: number,
    inputPhoneNumber: string,
    code: string,
    options: CredentialRequestOptions = {},
  ) {
    const phoneNumber = inputPhoneNumber.trim();
    await consumeBindingCode(userId, phoneNumber, code, options);
    await deps.uow.transaction(
      async (tx) => {
        const { userRepository, auditLogWriter } = tx;
        const updated = await userRepository.setMobile(userId, phoneNumber);
        if (updated === null) throw new UserNotFoundError("用户不存在或未启用");
        await auditLogWriter.recordAuditLog({
          ...options.requestContext,
          ...buildMobileBindSuccessAudit(userId, phoneNumber),
        });
        await tx.recordUserDocumentChange({ kind: "user", userId: updated.id });
      },
      { observability: options.requestContext },
    );
    return true;
  }

  async function sendBindingCode(userId: number, inputPhoneNumber: string, options: CredentialRequestOptions = {}) {
    const phone = inputPhoneNumber.trim();
    if (!isValidMobileNumber(phone)) throw new InvalidMobileError("无效手机号");
    const wait = await deps.acquireSubjectBudget(userId, SUBJECT_SEND_LIMIT, SUBJECT_WINDOW_SECONDS).catch(() => {
      throw new SmsUnavailableError();
    });
    if (wait > 0) throw new SmsCooldownError(wait);
    if (await deps.userRepository.isMobileRegisteredByOtherUser(phone, userId)) {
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
    options: CredentialRequestOptions = {},
  ) {
    if (!isValidMobileNumber(phoneNumber)) {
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

  return { setPassword, setMobile, sendBindingCode };
}

const SUBJECT_WINDOW_SECONDS = 600;
const SUBJECT_SEND_LIMIT = 10;
function buildSelfPasswordChangeFailureAudit(user: UserAuditTarget): AuditLogInput {
  return {
    action: "self.password.change",
    outcome: "failure",
    actorType: "user",
    actorUserId: user.id,
    actorUsername: user.username,
    ...userAuditTarget(user),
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
    ...userAuditTarget(user),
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
