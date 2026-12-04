import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { resolveAdminAuditContext } from "@backend/surfaces/admin/services/audit/audit.context";
import {
  RoleAssignmentCreateDtoSchema,
  RoleAssignmentPaginationQueryDtoSchema,
  RoleAssignmentScopeUpdateDtoSchema,
  RoleCreateDtoSchema,
  RolePaginationQueryDtoSchema,
  RoleStatusUpdateDtoSchema,
  RoleUpdateDtoSchema,
} from "@backend/surfaces/admin/services/role/role.schema";
import type { RoleService } from "@backend/surfaces/admin/services/role/role.service";
import { z } from "zod";
import { toRoleAssignmentVo, toRoleDetailVo, toRoleVo } from "./role.schema";

export interface CreateRoleAdapterDeps {
  roleService: Pick<
    RoleService,
    | "createAssignment"
    | "createRole"
    | "deleteAssignment"
    | "deleteRole"
    | "getRoleDetailByCode"
    | "searchAssignments"
    | "searchRolesForAdmin"
    | "updateAssignmentScope"
    | "updateRole"
    | "updateRoleStatus"
  >;
}

export function createRoleAdapter(deps: CreateRoleAdapterDeps) {
  const searchRole = defineAdminApiQueryOperation({
    operationId: "admin.role.search",
    input: RolePaginationQueryDtoSchema,

    handler: async (input) => {
      const { result, ...rest } = await deps.roleService.searchRolesForAdmin(input);
      return { result: result.map((row) => toRoleVo(row)), ...rest };
    },
  });

  const getRole = defineAdminApiQueryOperation({
    operationId: "admin.role.detail",
    input: z.object({ roleCode: z.string() }),

    handler: async ({ roleCode }) => toRoleDetailVo(await deps.roleService.getRoleDetailByCode(roleCode)),
  });

  const createRole = defineAdminApiMutationOperation({
    operationId: "admin.role.create",
    input: RoleCreateDtoSchema,

    handler: async (input, context) => {
      const outcome = await deps.roleService.createRole(input, resolveAdminAuditContext(context));
      return { ...outcome, result: toRoleDetailVo(outcome.result) };
    },
  });

  const updateRole = defineAdminApiMutationOperation({
    operationId: "admin.role.update",
    input: z.object({
      roleCode: z.string(),
      data: RoleUpdateDtoSchema,
    }),

    handler: async ({ roleCode, data }, context) =>
      deps.roleService.updateRole(roleCode, data, resolveAdminAuditContext(context)),
  });

  const updateRoleStatus = defineAdminApiMutationOperation({
    operationId: "admin.role.updateStatus",
    input: z.object({
      roleCode: z.string(),
      status: RoleStatusUpdateDtoSchema.shape.status,
    }),

    handler: async ({ roleCode, status }, context) =>
      deps.roleService.updateRoleStatus(roleCode, status, resolveAdminAuditContext(context)),
  });

  const deleteRole = defineAdminApiMutationOperation({
    operationId: "admin.role.delete",
    input: z.object({ roleCode: z.string() }),

    handler: ({ roleCode }, context) => deps.roleService.deleteRole(roleCode, resolveAdminAuditContext(context)),
  });

  const searchAssignment = defineAdminApiQueryOperation({
    operationId: "admin.role.assignments.search",
    input: z.object({
      roleCode: z.string(),
      query: RoleAssignmentPaginationQueryDtoSchema,
    }),

    handler: async ({ roleCode, query }) => {
      const { result, ...rest } = await deps.roleService.searchAssignments(roleCode, query);
      return { result: result.map((row) => toRoleAssignmentVo(row)), ...rest };
    },
  });

  const createAssignment = defineAdminApiMutationOperation({
    operationId: "admin.role.assignments.create",
    input: z.object({
      roleCode: z.string(),
      data: RoleAssignmentCreateDtoSchema,
    }),

    handler: async ({ roleCode, data }, context) => {
      const outcome = await deps.roleService.createAssignment(roleCode, data, resolveAdminAuditContext(context));
      return { ...outcome, result: toRoleAssignmentVo(outcome.result) };
    },
  });

  const updateAssignmentScope = defineAdminApiMutationOperation({
    operationId: "admin.role.assignments.updateScope",
    input: z.object({
      roleCode: z.string(),
      assignmentId: z.number().int().positive(),
      includeDescendants: RoleAssignmentScopeUpdateDtoSchema.shape.includeDescendants,
    }),

    handler: async ({ roleCode, assignmentId, includeDescendants }, context) =>
      deps.roleService.updateAssignmentScope(
        roleCode,
        assignmentId,
        includeDescendants,
        resolveAdminAuditContext(context),
      ),
  });

  const deleteAssignment = defineAdminApiMutationOperation({
    operationId: "admin.role.assignments.delete",
    input: z.object({
      roleCode: z.string(),
      assignmentId: z.number().int().positive(),
    }),

    handler: ({ roleCode, assignmentId }, context) =>
      deps.roleService.deleteAssignment(roleCode, assignmentId, resolveAdminAuditContext(context)),
  });

  const roleAdminRouter = router({
    search: searchRole.toTRPC(),
    detail: getRole.toTRPC(),
    create: createRole.toTRPC(),
    update: updateRole.toTRPC(),
    updateStatus: updateRoleStatus.toTRPC(),
    delete: deleteRole.toTRPC(),
    assignments: router({
      search: searchAssignment.toTRPC(),
      create: createAssignment.toTRPC(),
      updateScope: updateAssignmentScope.toTRPC(),
      delete: deleteAssignment.toTRPC(),
    }),
  });

  return {
    roleAdminRouter,
  };
}

export type RoleAdapter = ReturnType<typeof createRoleAdapter>;
