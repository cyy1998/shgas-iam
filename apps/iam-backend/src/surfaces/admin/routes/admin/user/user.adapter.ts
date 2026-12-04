import type { AdminUserQueries } from "@backend/directory/user/admin-queries";
import {
  UserAdminCreateDtoSchema,
  UserPaginationQueryDtoSchema,
  UserUpdateDtoSchema,
  UserWecomExternalBindingSchema,
} from "@backend/directory/user/admin-queries";
import type { AdminUserCommands } from "@backend/identity/account-lifecycle/admin-commands";
import type { RandomPort } from "@backend/surfaces/admin/composition/runtime/types";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import {
  authorizeAdminOperationForContext,
  getAdminAuthorizationContext,
  resolveAdminUserAuthorizationForContext,
} from "@backend/surfaces/admin/middlewares/admin-authorization.context";
import { getAdminAuditActor, getAdminAuditRequestContext } from "@backend/surfaces/admin/services/audit/audit.context";
import type { SessionEffectSchema } from "@backend/surfaces/admin/services/session-management/session-management.schema";
import { EmploymentStatus, OPEN_EMPLOYMENT_STATUSES, UserStatus } from "@iam/contracts-core";
import type { Context } from "hono";
import { z } from "zod";
import { toUserDetailVo, toUserVo } from "./user.schema";

const openEmploymentStatuses: readonly EmploymentStatus[] = OPEN_EMPLOYMENT_STATUSES;

export interface CreateUserAdapterDeps {
  random: Pick<RandomPort, "password">;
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

function resolveAuditContext(context?: unknown) {
  const hono = (context as { hono?: Context } | undefined)?.hono;
  if (!hono) {
    return undefined;
  }
  return {
    ...getAdminAuditActor(hono),
    ...getAdminAuditRequestContext(hono),
  };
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

    handler: async ({ username }, context) => {
      const { actor, policy } = getAdminAuthorizationContext(context.hono);
      const operationAuthorization = await authorizeAdminOperationForContext(context.hono, {
        operationId: "admin.user.detail",
        operationInput: { username },
      });
      const [userAuthorization, employmentAuthorization] = await Promise.all([
        policy.getUserAuthorization(actor, operationAuthorization.hrAdministrationScope),
        policy.getEmploymentAuthorization(actor, operationAuthorization.hrAdministrationScope),
      ]);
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

    handler: async (input, context) => {
      const mutation = await deps.userService.setUserForAdmin(input, resolveAuditContext(context));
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

    handler: async ({ username, data }, context) =>
      deps.userService.updateUser(
        username,
        data,
        resolveAuditContext(context),
        await resolveAdminUserAuthorizationForContext(context.hono, "admin.user.update"),
      ),
  });

  const updateUserStatus = defineAdminApiMutationOperation({
    operationId: "admin.user.updateStatus",
    input: z.object({
      username: z.string(),
      status: z.enum(UserStatus),
    }),

    handler: async ({ username, status }, context) =>
      deps.userService.updateUserStatus(
        username,
        status,
        resolveAuditContext(context),
        await resolveAdminUserAuthorizationForContext(context.hono, "admin.user.updateStatus"),
      ),
  });

  const deleteUser = defineAdminApiMutationOperation({
    operationId: "admin.user.delete",
    input: z.object({ username: z.string() }),

    handler: ({ username }, context) => deps.userService.deleteUser(username, resolveAuditContext(context)),
  });

  const unlinkWecom = defineAdminApiMutationOperation({
    operationId: "admin.user.unlinkWecom",
    input: z.object({ username: z.string() }),

    handler: ({ username }, context) => deps.userService.unlinkWecom(username, resolveAuditContext(context)),
  });

  const unlinkWecomExternalBinding = defineAdminApiMutationOperation({
    operationId: "admin.user.unlinkWecomExternalBinding",
    input: z.object({ username: z.string(), bindingId: UserWecomExternalBindingSchema.shape.id }),

    handler: ({ username, bindingId }, context) =>
      deps.userService.unlinkWecomExternalBinding(username, bindingId, resolveAuditContext(context)),
  });

  const resetPassword = defineAdminApiMutationOperation({
    operationId: "admin.user.resetPassword",
    input: z.object({ username: z.string() }),

    handler: async ({ username }, context) =>
      deps.userService.resetPasswordByUsername(
        username,
        resolveAuditContext(context),
        await resolveAdminUserAuthorizationForContext(context.hono, "admin.user.resetPassword"),
      ),
  });

  const generatePassword = defineAdminApiQueryOperation({
    operationId: "admin.user.generatePassword",
    input: z.object({}).optional(),

    handler: () => deps.random.password(8),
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
