import type { AdminUserCommands, AdminUserQueries } from "@backend/directory/user/admin";
import {
  UserAdminCreateDtoSchema,
  UserPaginationQueryDtoSchema,
  UserUpdateDtoSchema,
  UserWecomExternalBindingSchema,
} from "@backend/directory/user/admin";
import type { SessionEffectSchema } from "@backend/identity/session-management/admin";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { EmploymentStatus, OPEN_EMPLOYMENT_STATUSES, UserStatus } from "@iam/contracts-core";
import { z } from "zod";
import { toUserDetailVo, toUserVo } from "./user.schema";

const openEmploymentStatuses: readonly EmploymentStatus[] = OPEN_EMPLOYMENT_STATUSES;

export interface CreateUserAdapterDeps {
  random: { password: () => Promise<string> };
  userService: Pick<
    AdminUserCommands<z.infer<typeof SessionEffectSchema>> & AdminUserQueries,
    | "deleteUser"
    | "getUserDetailByUsernameForAdmin"
    | "listWecomExternalBindings"
    | "resetPasswordByUsername"
    | "searchUsersFuzzyForAdmin"
    | "setUserForAdmin"
    | "unlinkWecom"
    | "unlinkWecomExternalBinding"
    | "updateUser"
    | "updateUserStatus"
  >;
}

export function createUserAdapter(deps: CreateUserAdapterDeps) {
  const searchUser = defineAdminApiQueryOperation({
    operationId: "admin.user.search",
    input: UserPaginationQueryDtoSchema,

    handler: async (input) => {
      const { result, ...rest } = await deps.userService.searchUsersFuzzyForAdmin(input);
      return {
        result: result.map((u) => toUserVo(u)),
        ...rest,
      };
    },
  });

  const getUser = defineAdminApiQueryOperation({
    operationId: "admin.user.detail",
    input: z.object({ username: z.string() }),

    handler: async ({ username }, { authorization }) => {
      const userAuthorization = authorization.user();
      const employmentAuthorization = authorization.employment();
      const detail = await deps.userService.getUserDetailByUsernameForAdmin(
        username,
        userAuthorization.kind === "full",
      );
      const allowedActions = userAuthorization.getAllowedActions({
        status: detail.status,
        isDelete: detail.isDelete,
        openEmploymentOrganizationIds: detail.employments
          .filter((employment) => !employment.isDelete && openEmploymentStatuses.includes(employment.status))
          .map((employment) => employment.orgId),
        endedEmploymentOrganizationIds: detail.employments
          .filter((employment) => !employment.isDelete && employment.status === EmploymentStatus.Disable)
          .map((employment) => employment.orgId),
      });
      const externalWecomBindings =
        userAuthorization.kind === "full" && !detail.isDelete
          ? await deps.userService.listWecomExternalBindings(detail.id)
          : undefined;
      return toUserDetailVo(detail, allowedActions, employmentAuthorization, externalWecomBindings);
    },
  });

  const createUser = defineAdminApiMutationOperation({
    operationId: "admin.user.create",
    input: UserAdminCreateDtoSchema,

    handler: async (input, { auditContext }) => {
      const mutation = await deps.userService.setUserForAdmin(input, auditContext);
      return {
        ...mutation,
        result: { ...mutation.result, user: toUserVo(mutation.result.user) },
      };
    },
  });

  const updateUser = defineAdminApiMutationOperation({
    operationId: "admin.user.update",
    input: z.object({
      username: z.string(),
      data: UserUpdateDtoSchema,
    }),

    handler: ({ username, data }, { authorization, auditContext }) =>
      deps.userService.updateUser(username, data, auditContext, authorization.user()),
  });

  const updateUserStatus = defineAdminApiMutationOperation({
    operationId: "admin.user.updateStatus",
    input: z.object({
      username: z.string(),
      status: z.enum(UserStatus),
    }),

    handler: ({ username, status }, { authorization, auditContext }) =>
      deps.userService.updateUserStatus(username, status, auditContext, authorization.user()),
  });

  const deleteUser = defineAdminApiMutationOperation({
    operationId: "admin.user.delete",
    input: z.object({ username: z.string() }),

    handler: ({ username }, { auditContext }) => deps.userService.deleteUser(username, auditContext),
  });

  const unlinkWecom = defineAdminApiMutationOperation({
    operationId: "admin.user.unlinkWecom",
    input: z.object({ username: z.string() }),

    handler: ({ username }, { auditContext }) => deps.userService.unlinkWecom(username, auditContext),
  });

  const unlinkWecomExternalBinding = defineAdminApiMutationOperation({
    operationId: "admin.user.unlinkWecomExternalBinding",
    input: z.object({ username: z.string(), bindingId: UserWecomExternalBindingSchema.shape.id }),

    handler: ({ username, bindingId }, { auditContext }) =>
      deps.userService.unlinkWecomExternalBinding(username, bindingId, auditContext),
  });

  const resetPassword = defineAdminApiMutationOperation({
    operationId: "admin.user.resetPassword",
    input: z.object({ username: z.string() }),

    handler: ({ username }, { authorization, auditContext }) =>
      deps.userService.resetPasswordByUsername(username, auditContext, authorization.user()),
  });

  const generatePassword = defineAdminApiQueryOperation({
    operationId: "admin.user.generatePassword",
    input: z.object({}).optional(),

    handler: async () => await deps.random.password(),
  });

  const userAdminRouter = router({
    search: searchUser.toTRPC(),
    detail: getUser.toTRPC(),
    create: createUser.toTRPC(),
    update: updateUser.toTRPC(),
    updateStatus: updateUserStatus.toTRPC(),
    delete: deleteUser.toTRPC(),
    unlinkWecom: unlinkWecom.toTRPC(),
    unlinkWecomExternalBinding: unlinkWecomExternalBinding.toTRPC(),
    resetPassword: resetPassword.toTRPC(),
    generatePassword: generatePassword.toTRPC(),
  });

  return {
    userAdminRouter,
  };
}

export type UserAdapter = ReturnType<typeof createUserAdapter>;
