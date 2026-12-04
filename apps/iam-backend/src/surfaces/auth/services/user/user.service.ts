import { InvalidOldPasswordError, UserNotFoundError, UserPasswordUnchangedError } from "@backend/directory/domain/user";
import { withAuditRequestContext } from "@backend/platform/http/audit-request-context";
import {
  buildMobileBindSuccessAudit,
  buildSelfPasswordChangeFailureAudit,
  buildSelfPasswordChangeSuccessAudit,
} from "@backend/surfaces/auth/services/audit/events/self-user.audit";
import { UserStatus } from "@iam/contracts-core";
import type {
  ApiSubjectAccessLifecyclePort,
  ApiUserSessionRevocationPort,
  UserDocumentReaderPort,
  UserRequestOptions,
  UserUnitOfWorkPort,
} from "./user.port";
import type { UserRepository } from "./user.repository";
import type { UserMobileBinding } from "./user-mobile-binding.helper";
import type { UserPasswordHelper } from "./user-password.helper";

export interface UserServiceDeps {
  userRepository: Pick<
    UserRepository,
    | "findUserIdentityByUsername"
    | "getUserById"
    | "getUserBySubjectIdentifier"
    | "getUserByUsername"
    | "getUserByWxId"
    | "getUserByMobile"
  >;
  documentQuery: UserDocumentReaderPort;
  mobileBinding: Pick<UserMobileBinding, "consumeBindingCode">;
  passwordHelper: UserPasswordHelper;
  sessionRevocation: ApiUserSessionRevocationPort;
  subjectAccessLifecycle: ApiSubjectAccessLifecyclePort;
  uow: UserUnitOfWorkPort;
}

export function createUserService(deps: UserServiceDeps) {
  async function setPassword(
    username: string,
    oldPassword: string,
    newPassword: string,
    options: UserRequestOptions = {},
  ) {
    return await deps.uow.transaction(
      async (tx) => {
        const user = await tx.userRepository.getUserByUsername(username);
        if (user === null) {
          throw new UserNotFoundError("用户名不存在");
        }
        if (oldPassword === newPassword) {
          throw new UserPasswordUnchangedError("旧密码与新密码相同");
        }
        const isMatch = await deps.passwordHelper.verifyUserPassword(user, oldPassword);
        if (!isMatch) {
          await tx.auditLogWriter.recordAuditLog(
            withAuditRequestContext(options.requestContext, buildSelfPasswordChangeFailureAudit(user)),
          );
          throw new InvalidOldPasswordError("旧密码错误");
        }
        deps.passwordHelper.assertStrongPassword(newPassword);
        const newPasswordHash = await deps.passwordHelper.hashUserPassword(newPassword);
        await tx.userRepository.setPassword(user.id, newPasswordHash);
        await tx.auditLogWriter.recordAuditLog(
          withAuditRequestContext(options.requestContext, buildSelfPasswordChangeSuccessAudit(user)),
        );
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

  async function getActiveUserByMobile(mobile: string) {
    return await deps.userRepository.getUserByMobile(mobile);
  }

  async function getActiveUserById(userId: number) {
    return await deps.userRepository.getUserById(userId);
  }

  async function getActiveUserBySubjectIdentifier(subjectIdentifier: string) {
    return await deps.userRepository.getUserBySubjectIdentifier(subjectIdentifier);
  }

  async function getActiveUserByUsername(username: string) {
    return await deps.userRepository.getUserByUsername(username);
  }

  async function getActiveUserByWxId(wxId: string) {
    return await deps.userRepository.getUserByWxId(wxId);
  }

  async function pauseEnabledUser(userId: number, options: UserRequestOptions = {}) {
    const existing = await deps.userRepository.getUserById(userId);
    if (existing === null) return null;

    return await deps.subjectAccessLifecycle.run({
      subjectIdentifier: existing.subjectIdentifier,
      disposition: "disabled",
      mutate: async (receipt) =>
        await deps.uow.transaction(
          async (tx) =>
            await tx.subjectAccessMutation.runMutation(
              receipt,
              async () => {
                const updatedUser = await tx.userRepository.updateEnabledUserStatus(userId, UserStatus.Pause);
                if (updatedUser === null) return null;

                await tx.userDocumentInvalidation.recordChanges([{ kind: "user", userId }]);
                return updatedUser;
              },
              () => "disabled",
            ),
          { observability: options.requestContext },
        ),
      revokeSessions: async (_result, context) => {
        await deps.sessionRevocation.revokeUserSessions({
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
    await deps.mobileBinding.consumeBindingCode(userId, phoneNumber, code, options);
    await deps.uow.transaction(
      async (tx) => {
        const updated = await tx.userRepository.setMobile(userId, phoneNumber);
        if (updated === null) throw new UserNotFoundError("用户不存在或未启用");
        await tx.auditLogWriter.recordAuditLog(
          withAuditRequestContext(options.requestContext, buildMobileBindSuccessAudit(userId, phoneNumber)),
        );
        await tx.userDocumentInvalidation.recordChanges([{ kind: "user", userId: updated.id }]);
      },
      { observability: options.requestContext },
    );
    return true;
  }

  async function getLoginProfileById(userId: number) {
    return await deps.documentQuery.getLoginProfileByUserId(userId);
  }

  async function getUserMobileByUsername(username: string): Promise<string | null> {
    try {
      return await deps.documentQuery.getMobileByUsername(username);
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
    getActiveUserById,
    getActiveUserBySubjectIdentifier,
    getActiveUserByMobile,
    getActiveUserByUsername,
    getActiveUserByWxId,
    pauseEnabledUser,
    setMobile,
    getLoginProfileById,
    getUserMobileByUsername,
  };
}

export type UserService = ReturnType<typeof createUserService>;
