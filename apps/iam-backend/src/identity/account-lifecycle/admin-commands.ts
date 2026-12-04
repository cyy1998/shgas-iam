import { type AdminAuditContext, adminAuditTransactionOptions } from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import type { AdminUserAuthorization } from "@backend/directory/authorization/admin";
import {
  UserDtoSchema,
  UserHasOpenClientDelegationError,
  UserHasOpenEmploymentError,
  UserNotFoundError,
  UsernameAlreadyExistsError,
} from "@backend/directory/domain/user";
import type { UserAdminCreateDto, UserUpdateDto } from "@backend/directory/user/admin-queries";
import { buildAdminUserAudit, type UserFacts } from "@backend/directory/user/facts";
import type { SubjectAccessMutationReceipt } from "@backend/identity/subject-access";
import type { SubjectAccessLifecycle } from "@backend/identity/subject-access/lifecycle";
import { BadRequestError, CustomError } from "@backend/platform/runtime/errors";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { CommonErrorCode, UserStatus } from "@iam/contracts-core";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type { AdminMutationResult } from "@iam/contracts-directory";
import { type AdminUserParticipants, bindAdminUserParticipants } from "./internal/admin-user-participants";
import { runAdminSubjectAccessMutation } from "./internal/subject-access-mutation";

export { bindResignationParticipants, createResignUser, type ResignUser } from "./internal/resign";

type UserRecord = NonNullable<Awaited<ReturnType<UserFacts["lockUserByUsername"]>>>;

export interface AdminUserCommandDeps<SessionEffect = unknown>
  extends Pick<AdminSourceCommandDeps, "uow" | "recordUserDocumentChanges"> {
  userRepository: Pick<
    UserFacts,
    "getAnyUserByUsername" | "getOpenEmploymentOrganizationIdsByUserId" | "getUserByUsernameForAdmin"
  >;
  passwordHasher: { hashPassword: (password: string) => Promise<string> };
  random: { password: (length: number) => string; uuid: () => string };
  sessionRevocation: {
    revokeUserSessions: (input: {
      userId: number;
      subjectIdentifier: string;
      reason: "user_disabled" | "user_deleted" | "admin_revoke";
      exceptPrincipalSessionId?: string;
      onlySubjectAccessTransitionId?: string;
      auditContext?: AdminAuditContext;
    }) => Promise<unknown>;
  };
  resetPasswordSessionEffect?: (input: {
    userId: number;
    subjectIdentifier: string;
    exceptPrincipalSessionId?: string;
    auditContext?: AdminAuditContext;
  }) => Promise<SessionEffect>;
  subjectAccessLifecycle: Pick<SubjectAccessLifecycle, "run">;
}

export function createAdminUserCommands<SessionEffect = never>(
  deps: AdminUserCommandDeps<SessionEffect>,
  bind = bindAdminUserParticipants,
) {
  const adminMutation = createAdminMutation(deps.uow);

  async function withLockedUser<Result>(
    username: string,
    includeDeleted: boolean,
    auditContext: AdminAuditContext | undefined,
    command: (
      participants: AdminUserParticipants,
      user: UserRecord,
      afterCommit: SourceTx["afterCommit"],
    ) => Promise<AdminMutationResult<Result>>,
  ) {
    return await adminMutation.locked(
      async (tx) => {
        const participants = bind(tx, deps.recordUserDocumentChanges);
        const user = await participants.userRepository.lockUserByUsername(username, includeDeleted);
        return user === null ? null : { user, participants };
      },
      () => new UserNotFoundError("用户不存在"),
      (tx, { user, participants }) => command(participants, user, tx.afterCommit),
      adminAuditTransactionOptions(auditContext),
    );
  }

  const userMutationActions = {
    editProfile: {
      operationId: "admin.user.update",
      auditAction: "admin.user.update",
    },
    resetPassword: {
      operationId: "admin.user.resetPassword",
      auditAction: "admin.user.reset_password",
    },
    changeStatus: {
      operationId: "admin.user.updateStatus",
      auditAction: "admin.user.status_update",
    },
  } as const;

  async function assertUserActionAllowed(
    repository: Pick<UserFacts, "getOpenEmploymentOrganizationIdsByUserId">,
    user: UserRecord,
    authorization: AdminUserAuthorization | undefined,
    action: keyof typeof userMutationActions,
  ) {
    if (authorization?.kind !== "scoped") return;
    const openEmploymentOrganizationIds = await repository.getOpenEmploymentOrganizationIdsByUserId(user.id);
    const decision = authorization.getAllowedActions({
      status: user.status,
      isDelete: user.isDelete,
      openEmploymentOrganizationIds,
      endedEmploymentOrganizationIds: [],
    })[action];
    if (!decision.allowed) {
      authorization.denyMutation({
        operationId: userMutationActions[action].operationId,
        resourceIdentifier: user.username,
        reason: decision.reason,
      });
    }
  }

  function currentPrincipalSessionException(userId: number, auditContext?: AdminAuditContext) {
    if (auditContext?.actorType !== "admin" || auditContext.actorUserId !== userId) return undefined;
    return auditContext.principalSessionId ?? undefined;
  }

  async function setUserForAdmin(dto: UserAdminCreateDto, auditContext?: AdminAuditContext) {
    const existing = await deps.userRepository.getAnyUserByUsername(dto.username);
    if (existing !== null) {
      throw new UsernameAlreadyExistsError("用户名已存在");
    }
    const subjectIdentifier = deps.random.uuid();
    const disposition = (dto.status ?? UserStatus.Enable) === UserStatus.Enable ? "awaiting_publication" : "disabled";
    return await runAdminSubjectAccessMutation(deps.subjectAccessLifecycle, {
      subjectIdentifier,
      disposition,
      mutate: async (receipt) =>
        await adminMutation.transaction(async (sourceTx) => {
          const tx = bind(sourceTx, deps.recordUserDocumentChanges);
          return await tx.subjectAccessMutation.runMutation(
            receipt,
            async () => {
              const existing = await tx.userRepository.getAnyUserByUsername(dto.username);
              if (existing !== null) {
                throw new UsernameAlreadyExistsError("用户名已存在");
              }
              const attributes = await tx.userRepository.prepareCustomAttributeWrite({}, dto.customAttributes);
              const plainPassword = dto.password ?? deps.random.password(8);
              const passwordHash = await deps.passwordHasher.hashPassword(plainPassword);
              const createdUser = await tx.userRepository.setUserForAdmin({
                username: dto.username,
                name: dto.name,
                userType: dto.userType,
                password: passwordHash,
                mobile: dto.mobile ?? null,
                wxId: dto.wxId ?? null,
                status: dto.status ?? UserStatus.Enable,
                orderNum: dto.orderNum ?? 0,
                subjectIdentifier,
                ...(attributes.changes.length > 0 ? { customAttributes: attributes.values } : {}),
              });
              if (createdUser === null) throw new Error("User insert returned no row");
              await tx.auditService.recordAuditLog(
                buildAdminUserAudit(
                  "admin.user.create",
                  createdUser,
                  {
                    changed: true,
                    userType: dto.userType,
                    status: dto.status ?? UserStatus.Enable,
                    orderNum: dto.orderNum ?? 0,
                    passwordProvided: dto.password !== undefined,
                    ...(attributes.changes.length > 0 ? { customAttributeChanges: attributes.changes } : {}),
                  },
                  auditContext,
                ),
              );
              await tx.userDocumentInvalidation.recordChanges([{ kind: "user", userId: createdUser.id }]);
              return {
                changed: true,
                result: {
                  user: UserDtoSchema.parse(createdUser),
                  username: createdUser.username,
                  generatedPassword: dto.password ? null : plainPassword,
                },
              };
            },
            () => (disposition === "disabled" ? "disabled" : "enabled"),
          );
        }, adminAuditTransactionOptions(auditContext)),
      observability: {
        requestId: auditContext?.requestId ?? undefined,
        traceId: auditContext?.traceId ?? undefined,
      },
    });
  }

  async function updateUser(
    username: string,
    data: UserUpdateDto,
    auditContext?: AdminAuditContext,
    authorization?: AdminUserAuthorization,
    authorizationAction: "editProfile" | "changeStatus" = "editProfile",
  ) {
    const { customAttributes, ...profilePatch } = data;
    if (customAttributes !== undefined && authorization?.kind === "scoped") {
      authorization.denyMutation({
        operationId: "admin.user.update",
        resourceIdentifier: username,
        reason: "ACTION_NOT_GRANTED",
      });
    }
    if (
      Object.keys(customAttributes ?? {}).length === 0 &&
      !Object.values(profilePatch).some((value) => value !== undefined)
    )
      throw new BadRequestError("至少提交一个用户更新字段");
    const existing =
      authorization?.kind === "scoped" && data.status !== undefined
        ? await deps.userRepository.getAnyUserByUsername(username)
        : await deps.userRepository.getUserByUsernameForAdmin(username);
    if (existing === null && authorization?.kind !== "scoped") {
      throw new UserNotFoundError("用户不存在");
    }

    const mutate = async (receipt?: SubjectAccessMutationReceipt) => {
      return await withLockedUser(username, authorization?.kind === "scoped", auditContext, async (tx, current) => {
        const mutation = async () => {
          await assertUserActionAllowed(tx.userRepository, current, authorization, authorizationAction);
          const attributes = await tx.userRepository.prepareCustomAttributeWrite(
            current.customAttributes ?? {},
            customAttributes,
          );
          const changes = {
            name: profilePatch.name !== current.name ? profilePatch.name : undefined,
            mobile: profilePatch.mobile !== current.mobile ? profilePatch.mobile : undefined,
            userType: profilePatch.userType !== current.userType ? profilePatch.userType : undefined,
            status: profilePatch.status !== current.status ? profilePatch.status : undefined,
            orderNum: profilePatch.orderNum !== current.orderNum ? profilePatch.orderNum : undefined,
            customAttributes: attributes.changes.length > 0 ? attributes.values : undefined,
          };
          const changed = Object.values(changes).some((value) => value !== undefined);
          const updatedUser = changed ? await tx.userRepository.updateUserByUsername(username, changes) : current;
          if (updatedUser === null) {
            if (authorization?.kind === "scoped") {
              authorization.denyMutation({
                operationId: userMutationActions[authorizationAction].operationId,
                resourceIdentifier: username,
                reason: "USER_NOT_HR_MANAGED",
              });
            }
            throw new Error("Locked User update returned no row");
          }
          if (changed || data.status !== undefined) {
            await tx.auditService.recordAuditLog(
              buildAdminUserAudit(
                userMutationActions[authorizationAction].auditAction,
                updatedUser,
                {
                  patch: profilePatch,
                  changed,
                  ...(attributes.changes.length > 0 ? { customAttributeChanges: attributes.changes } : {}),
                },
                auditContext,
              ),
            );
          }
          if (changed) {
            await tx.userDocumentInvalidation.recordChanges([{ kind: "user", userId: current.id }]);
          }
          return {
            changed,
            result: {
              current,
              disposition:
                current.status === updatedUser.status
                  ? ("restore_previous" as const)
                  : updatedUser.status === UserStatus.Enable
                    ? ("awaiting_publication" as const)
                    : ("disabled" as const),
            },
          };
        };
        if (receipt === undefined) return await mutation();
        return await tx.subjectAccessMutation.runMutation(receipt, mutation, (result) =>
          result.result.disposition === "restore_previous"
            ? "rollback"
            : result.result.disposition === "disabled"
              ? "disabled"
              : "enabled",
        );
      });
    };

    if (data.status !== undefined) {
      if (existing === null) throw new UserNotFoundError("用户不存在");
      await assertUserActionAllowed(deps.userRepository, existing, authorization, authorizationAction);
      const result = await runAdminSubjectAccessMutation<Awaited<ReturnType<typeof mutate>>>(
        deps.subjectAccessLifecycle,
        {
          subjectIdentifier: existing.subjectIdentifier,
          disposition: (result) => result.result.disposition,
          mutate: async (receipt) => await mutate(receipt),
          revokeSessions: async (result, context) => {
            await deps.sessionRevocation.revokeUserSessions({
              userId: result.result.current.id,
              subjectIdentifier: result.result.current.subjectIdentifier,
              reason: "user_disabled",
              onlySubjectAccessTransitionId: context.invalidatedSubjectAccessTransitionId,
              auditContext,
            });
          },
          observability: {
            requestId: auditContext?.requestId ?? undefined,
            traceId: auditContext?.traceId ?? undefined,
          },
        },
      );
      return { changed: result.changed, result: null };
    }

    const result = await mutate();
    return { changed: result.changed, result: null };
  }

  async function updateUserStatus(
    username: string,
    status: UserStatus,
    auditContext?: AdminAuditContext,
    authorization?: AdminUserAuthorization,
  ) {
    return await updateUser(username, { status }, auditContext, authorization, "changeStatus");
  }

  async function unlinkWecom(username: string, auditContext?: AdminAuditContext) {
    return await withLockedUser(username, false, auditContext, async (tx, current) => {
      const changed = current.wxId !== null;
      if (changed && (await tx.userRepository.unlinkWecom(current.id)) === null) {
        throw new Error("Locked User WeCom unlink returned no row");
      }
      await tx.auditService.recordAuditLog(
        buildAdminUserAudit("admin.user.unlink_wecom", current, { changed }, auditContext),
      );
      if (changed) {
        await tx.userDocumentInvalidation.recordChanges([{ kind: "user", userId: current.id }]);
      }
      return { changed, result: null };
    });
  }

  async function unlinkWecomExternalBinding(username: string, bindingId: number, auditContext?: AdminAuditContext) {
    return await withLockedUser(username, false, auditContext, async (tx, current) => {
      const binding = await tx.userRepository.lockWecomExternalBinding(current.id, bindingId);
      if (binding === null) {
        throw new CustomError("企业微信绑定不存在", {
          code: CommonErrorCode.NotFound,
          httpStatus: HttpStatusCodes.NOT_FOUND,
        });
      }
      const changed = binding.revokedAt === null;
      if (changed && !(await tx.userRepository.revokeWecomExternalBinding(current.id, bindingId))) {
        throw new Error("Locked external WeCom binding unlink returned no row");
      }
      await tx.auditService.recordAuditLog(
        buildAdminUserAudit(
          "admin.user.unlink_wecom",
          current,
          { changed, bindingId, identityType: "openid" },
          auditContext,
        ),
      );
      return { changed, result: null };
    });
  }

  async function deleteUser(username: string, auditContext?: AdminAuditContext) {
    const existing = await deps.userRepository.getUserByUsernameForAdmin(username);
    if (existing === null) {
      throw new UserNotFoundError("用户不存在");
    }
    return await runAdminSubjectAccessMutation(deps.subjectAccessLifecycle, {
      subjectIdentifier: existing.subjectIdentifier,
      disposition: "disabled",
      mutate: async (receipt) =>
        await withLockedUser(
          username,
          false,
          auditContext,
          async (tx, current) =>
            await tx.subjectAccessMutation.runMutation(
              receipt,
              async () => {
                const openEmployments = await tx.userRepository.countOpenEmploymentsByUsername(username);
                if (openEmployments > 0) {
                  throw new UserHasOpenEmploymentError();
                }
                if (await tx.userRepository.hasOpenClientDelegationsByUserId(current.id)) {
                  throw new UserHasOpenClientDelegationError();
                }
                const deletedUser = await tx.userRepository.softDeleteUserByUsername(username);
                if (deletedUser === null) throw new Error("Locked User delete returned no row");
                await tx.userRepository.revokeAllWecomExternalBindings(current.id);
                await tx.auditService.recordAuditLog(
                  buildAdminUserAudit(
                    "admin.user.delete",
                    deletedUser,
                    {
                      changed: true,
                      deleted: true,
                    },
                    auditContext,
                  ),
                );
                await tx.userDocumentInvalidation.recordChanges([{ kind: "user", userId: current.id }]);
                return { changed: true, result: null };
              },
              () => "disabled",
            ),
        ),
      revokeSessions: async (_result, context) => {
        await deps.sessionRevocation.revokeUserSessions({
          userId: existing.id,
          subjectIdentifier: existing.subjectIdentifier,
          reason: "user_deleted",
          onlySubjectAccessTransitionId: context.invalidatedSubjectAccessTransitionId,
          auditContext,
        });
      },
      observability: {
        requestId: auditContext?.requestId ?? undefined,
        traceId: auditContext?.traceId ?? undefined,
      },
    });
  }

  async function resetPasswordByUsername(
    username: string,
    auditContext?: AdminAuditContext,
    authorization?: AdminUserAuthorization,
  ) {
    let sessions: SessionEffect | undefined;
    const result = await withLockedUser(
      username,
      authorization?.kind === "scoped",
      auditContext,
      async (tx, user, afterCommit) => {
        await assertUserActionAllowed(tx.userRepository, user, authorization, "resetPassword");
        if (
          deps.resetPasswordSessionEffect &&
          auditContext?.actorUserId === user.id &&
          !auditContext.principalSessionId
        ) {
          throw new BadRequestError("当前管理会话缺失，未重置密码");
        }
        const newPassword = deps.random.password(8);
        const newPasswordHash = await deps.passwordHasher.hashPassword(newPassword);
        const updatedUser = await tx.userRepository.setPassword(user.id, newPasswordHash);
        if (updatedUser === null) throw new UserNotFoundError("用户不存在或状态不可用");
        await tx.auditService.recordAuditLog(
          buildAdminUserAudit(
            userMutationActions.resetPassword.auditAction,
            user,
            {
              passwordReset: true,
              changed: true,
            },
            auditContext,
          ),
        );
        const resetPasswordSessionEffect = deps.resetPasswordSessionEffect;
        if (resetPasswordSessionEffect) {
          afterCommit.required("admin.session_revoke.user", async () => {
            sessions = await resetPasswordSessionEffect({
              userId: user.id,
              subjectIdentifier: user.subjectIdentifier,
              exceptPrincipalSessionId: currentPrincipalSessionException(user.id, auditContext),
              auditContext,
            });
          });
        } else {
          afterCommit.bestEffort("admin.session_revoke.user", async () => {
            await deps.sessionRevocation.revokeUserSessions({
              userId: user.id,
              subjectIdentifier: user.subjectIdentifier,
              reason: "admin_revoke",
              exceptPrincipalSessionId: currentPrincipalSessionException(user.id, auditContext),
              auditContext,
            });
          });
        }
        return { changed: true, result: newPassword };
      },
    );
    return { ...result, ...(sessions === undefined ? {} : { sessions }) };
  }

  return {
    deleteUser,
    resetPasswordByUsername,
    setUserForAdmin,
    unlinkWecom,
    unlinkWecomExternalBinding,
    updateUser,
    updateUserStatus,
  };
}

export type AdminUserCommands<SessionEffect> = ReturnType<typeof createAdminUserCommands<SessionEffect>>;
