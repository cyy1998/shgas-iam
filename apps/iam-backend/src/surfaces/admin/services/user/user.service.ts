import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { RoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import { selectActiveCustomAttributeValues } from "@backend/directory/domain/custom-attributes/custom-attribute.rules";
import {
  UserHasOpenClientDelegationError,
  UserHasOpenEmploymentError,
  UserNotFoundError,
  UsernameAlreadyExistsError,
} from "@backend/directory/domain/user";
import type {
  SubjectAccessMutationReceipt,
  SubjectAccessOperation,
  SubjectAccessTransitionTarget,
} from "@backend/identity/subject-access";
import { requireSubjectAccessOperation } from "@backend/identity/subject-access";
import type { SubjectAccessLifecycle } from "@backend/identity/subject-access/lifecycle";
import { BadRequestError, CustomError } from "@backend/platform/runtime/errors";
import type { UnitOfWorkPort } from "@backend/platform/unit-of-work";
import type { PasswordHasherPort, RandomPort } from "@backend/surfaces/admin/composition/runtime/types";
import type { AdminUserAuthorization } from "@backend/surfaces/admin/services/admin-authorization/admin-user-authorization.type";
import type { AdminAuditContext } from "@backend/surfaces/admin/services/audit/audit.context";
import { adminAuditTransactionOptions } from "@backend/surfaces/admin/services/audit/audit.context";
import type { AuditLogWriterPort } from "@backend/surfaces/admin/services/audit/audit.service";
import { buildAdminUserAudit } from "@backend/surfaces/admin/services/audit/events/user.audit";
import type { CustomAttributeRepository } from "@backend/surfaces/admin/services/custom-attribute/custom-attribute.repository";
import { prepareCustomAttributeWrite } from "@backend/surfaces/admin/services/custom-attribute/custom-attribute-values";
import type { EmploymentRepository } from "@backend/surfaces/admin/services/employment/employment.repository";
import {
  EmploymentDetailDtoSchema,
  toEmploymentDto,
} from "@backend/surfaces/admin/services/employment/employment.schema";
import type { SessionEffectSchema } from "@backend/surfaces/admin/services/session-management/session-management.schema";
import { runAdminSubjectAccessMutation } from "@backend/surfaces/admin/services/user/subject-access-mutation";
import { UserDtoSchema, UserProfileDetailSchema } from "@backend/surfaces/admin/services/user/user.schema";
import { CommonErrorCode, EmploymentStatus, UserStatus } from "@iam/contracts-core";
import { CustomAttributeDefinitionSchema } from "@iam/contracts-core/custom-attributes";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type { z } from "zod";
import type { UserRepository } from "./user.repository";
import type { User, UserAdminCreateDto, UserDetailDto, UserPaginationQueryDto, UserUpdateDto } from "./user.type";

export interface AdminUserTransactionPorts {
  userRepository: Pick<
    UserRepository,
    | "getAnyUserByUsername"
    | "lockUserByUsername"
    | "getUserByUsernameForAdmin"
    | "getUserByUsernameIncludingDeletedForAuthorization"
    | "getOpenEmploymentOrganizationIdsByUserId"
    | "setUserForAdmin"
    | "updateUserByUsername"
    | "hasOpenClientDelegationsByUserId"
    | "countOpenEmploymentsByUsername"
    | "softDeleteUserByUsername"
    | "setPassword"
    | "unlinkWecom"
    | "lockWecomExternalBinding"
    | "revokeWecomExternalBinding"
    | "revokeAllWecomExternalBindings"
  >;
  customAttributeDefinitions: Pick<CustomAttributeRepository, "lockForValues">;
  auditService: AuditLogWriterPort;
  subjectAccessMutation: {
    runMutation: <T>(
      receipt: SubjectAccessMutationReceipt,
      mutation: () => Promise<T>,
      resolveTarget: (result: T) => SubjectAccessTransitionTarget,
    ) => Promise<T>;
  };
  userDocumentInvalidation: {
    recordChanges: (changes: readonly AdminUserDocumentChange[]) => Promise<void>;
  };
}

export interface AdminUserServiceDeps {
  userRepository: Pick<
    UserRepository,
    | "getAnyUserByUsername"
    | "getOpenEmploymentOrganizationIdsByUserId"
    | "getUserBySubjectIdentifierForPermittedAdmin"
    | "getUserByUsernameForAdmin"
    | "getUserByUsernameIncludingDeletedForAuthorization"
    | "listWecomExternalBindings"
    | "searchUsersFuzzyPaged"
  >;
  customAttributeDefinitions: Pick<CustomAttributeRepository, "list">;
  employmentRepository: Pick<EmploymentRepository, "getAllEmploymentsByUserIdForAdmin">;
  roleAssignmentResolver: Pick<RoleAssignmentResolver, "resolveEffectiveRoles">;
  roleRepository: { getRoleNamesByIds: (ids: number[]) => Promise<Array<{ roleCode: string; roleName: string }>> };
  passwordHasher: Pick<PasswordHasherPort, "hashPassword">;
  random: Pick<RandomPort, "password" | "uuid">;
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
  }) => Promise<z.infer<typeof SessionEffectSchema>>;
  subjectAccessLifecycle: Pick<SubjectAccessLifecycle, "run">;
  uow: UnitOfWorkPort<AdminUserTransactionPorts>;
}

export interface AdminUserDocumentChange {
  readonly kind: "user";
  readonly userId: number;
}

export function createUserService(deps: AdminUserServiceDeps) {
  const adminMutation = createAdminMutation(deps.uow);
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
    repository: Pick<UserRepository, "getOpenEmploymentOrganizationIdsByUserId">,
    user: User,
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

  async function getUserDetailByUsernameForAdmin(
    username: string,
    includeCustomAttributes = false,
  ): Promise<UserDetailDto> {
    const user = await deps.userRepository.getUserByUsernameForAdmin(username);
    if (user === null) {
      throw new UserNotFoundError("用户不存在");
    }
    const detail = await getUserDetailForAdmin(user);
    if (includeCustomAttributes) {
      const definitions = await deps.customAttributeDefinitions.list("user", true);
      detail.customAttributeDefinitions = definitions.map((definition) =>
        CustomAttributeDefinitionSchema.parse(definition),
      );
      detail.customAttributes = selectActiveCustomAttributeValues(user.customAttributes ?? {}, definitions);
    }
    return detail;
  }

  async function getUserDetailForPermittedAdmin(
    operation: SubjectAccessOperation,
    subjectIdentifier: string,
  ): Promise<UserDetailDto> {
    requireSubjectAccessOperation(operation).requirePermission(subjectIdentifier);
    const user = await deps.userRepository.getUserBySubjectIdentifierForPermittedAdmin(subjectIdentifier);
    if (user === null) throw new UserNotFoundError("用户不存在");
    const detail = await getUserDetailForAdmin(user);
    requireSubjectAccessOperation(operation).requirePermission(subjectIdentifier);
    return detail;
  }

  async function getUserDetailForAdmin(user: User): Promise<UserDetailDto> {
    const userDto = UserProfileDetailSchema.parse(user);
    const employments = await deps.employmentRepository.getAllEmploymentsByUserIdForAdmin(userDto.id);
    const rolesByEmployment = await deps.roleAssignmentResolver.resolveEffectiveRoles({
      employmentIds: employments.map((employment) => employment.id),
    });
    const employmentDtos = [];
    const roleIds = [...new Set([...rolesByEmployment.values()].flatMap((roles) => roles.map((role) => role.id)))];
    const roleNames = new Map(
      (await deps.roleRepository.getRoleNamesByIds(roleIds)).map((role) => [role.roleCode, role.roleName]),
    );
    for (const employment of employments) {
      const roles = rolesByEmployment.get(employment.id) ?? [];
      const employmentDto = EmploymentDetailDtoSchema.parse(toEmploymentDto(employment));
      employmentDto.roles = roles.map((r) => r.roleCode);
      employmentDto.roleNames = Object.fromEntries(
        roles.flatMap((role) => {
          const name = roleNames.get(role.roleCode);
          return name === undefined ? [] : [[role.roleCode, name]];
        }),
      );
      employmentDtos.push(employmentDto);
    }
    userDto.employments = employmentDtos;
    const currentEmploymentDtos = employmentDtos.filter((e) => e.status === EmploymentStatus.Enable);
    userDto.roles = [...new Set(currentEmploymentDtos.flatMap((e) => e.roles))];
    userDto.roleNames = Object.fromEntries(currentEmploymentDtos.flatMap((e) => Object.entries(e.roleNames)));
    return userDto;
  }

  async function searchUsersFuzzyForAdmin(userPageQuery: UserPaginationQueryDto) {
    const { rows, total } = await deps.userRepository.searchUsersFuzzyPaged(userPageQuery);
    const result = rows.map((u) => UserDtoSchema.parse(u));
    const pages = total === 0 ? 0 : Math.ceil(total / userPageQuery.pageSize);
    return {
      result,
      total,
      pageNum: userPageQuery.pageNum,
      pageSize: userPageQuery.pageSize,
      pages,
    };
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
        await adminMutation.transaction(
          async (tx) =>
            await tx.subjectAccessMutation.runMutation(
              receipt,
              async () => {
                const existing = await tx.userRepository.getAnyUserByUsername(dto.username);
                if (existing !== null) {
                  throw new UsernameAlreadyExistsError("用户名已存在");
                }
                const attributes = await prepareCustomAttributeWrite(
                  tx.customAttributeDefinitions,
                  "user",
                  {},
                  dto.customAttributes,
                );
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
            ),
          adminAuditTransactionOptions(auditContext),
        ),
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
        ? await deps.userRepository.getUserByUsernameIncludingDeletedForAuthorization(username)
        : await deps.userRepository.getUserByUsernameForAdmin(username);
    if (existing === null && authorization?.kind !== "scoped") {
      throw new UserNotFoundError("用户不存在");
    }

    const mutate = async (receipt?: SubjectAccessMutationReceipt) => {
      return await adminMutation.locked(
        (tx) => tx.userRepository.lockUserByUsername(username, authorization?.kind === "scoped"),
        () => new UserNotFoundError("用户不存在"),
        async (tx, current) => {
          const mutation = async () => {
            await assertUserActionAllowed(tx.userRepository, current, authorization, authorizationAction);
            const attributes = await prepareCustomAttributeWrite(
              tx.customAttributeDefinitions,
              "user",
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
        },
        adminAuditTransactionOptions(auditContext),
      );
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
    return await adminMutation.locked(
      (tx) => tx.userRepository.lockUserByUsername(username),
      () => new UserNotFoundError("用户不存在"),
      async (tx, current) => {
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
      },
      adminAuditTransactionOptions(auditContext),
    );
  }

  async function unlinkWecomExternalBinding(username: string, bindingId: number, auditContext?: AdminAuditContext) {
    return await adminMutation.locked(
      (tx) => tx.userRepository.lockUserByUsername(username),
      () => new UserNotFoundError("用户不存在"),
      async (tx, current) => {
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
      },
      adminAuditTransactionOptions(auditContext),
    );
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
        await adminMutation.locked(
          (tx) => tx.userRepository.lockUserByUsername(username),
          () => new UserNotFoundError("用户不存在"),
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
          adminAuditTransactionOptions(auditContext),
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
    let sessions: Awaited<ReturnType<NonNullable<typeof deps.resetPasswordSessionEffect>>> | undefined;
    const result = await adminMutation.locked(
      (tx) => tx.userRepository.lockUserByUsername(username, authorization?.kind === "scoped"),
      () => new UserNotFoundError("用户不存在"),
      async (tx, user) => {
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
        if (deps.resetPasswordSessionEffect) {
          tx.afterCommit.required("admin.session_revoke.user", async () => {
            sessions = await deps.resetPasswordSessionEffect!({
              userId: user.id,
              subjectIdentifier: user.subjectIdentifier,
              exceptPrincipalSessionId: currentPrincipalSessionException(user.id, auditContext),
              auditContext,
            });
          });
        } else {
          tx.afterCommit.bestEffort("admin.session_revoke.user", async () => {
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
      adminAuditTransactionOptions(auditContext),
    );
    return { ...result, ...(sessions === undefined ? {} : { sessions }) };
  }

  return {
    deleteUser,
    getUserDetailForPermittedAdmin,
    getUserDetailByUsernameForAdmin,
    listWecomExternalBindings: deps.userRepository.listWecomExternalBindings,
    resetPasswordByUsername,
    searchUsersFuzzyForAdmin,
    setUserForAdmin,
    unlinkWecom,
    unlinkWecomExternalBinding,
    updateUser,
    updateUserStatus,
  };
}

export type UserService = ReturnType<typeof createUserService>;
