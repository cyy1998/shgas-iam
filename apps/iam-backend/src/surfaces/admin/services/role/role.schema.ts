import { insertRoleSchema, updateRoleSchema } from "@backend/platform/db/schema/public";
import { createPageQuerySchema } from "@backend/surfaces/admin/lib/pagination/schema";
import {
  RoleClientSummaryDtoSchema,
  RoleDetailDtoSchema,
  RoleDtoSchema,
} from "@backend/surfaces/admin/services/role/contracts";
import {
  GLOBAL_ROLE_PREFIX,
  isGlobalRoleCode,
  RoleAssignmentTargetType,
  RoleStatus,
  RoleType,
} from "@iam/contracts-core";
import { z } from "zod";

export {
  RoleAssignmentDtoSchema,
  RoleAssignmentTargetSummaryDtoSchema,
  RoleClientSummaryDtoSchema,
  RoleDtoSchema,
  RoleSchema,
  toRoleAssignmentDto,
  toRoleDetailDto,
  toRoleDto,
} from "@backend/surfaces/admin/services/role/contracts";

export const RolePaginationQueryDtoSchema = createPageQuerySchema(
  z.object({
    fuzzyConditions: z.object({
      text: z.string().optional(),
    }),
    exactConditions: z.object({
      clientCode: z.string().optional(),
      roleType: z.enum(RoleType).optional(),
      status: z.enum(RoleStatus).optional(),
    }),
  }),
);

const RoleCreateFieldsSchema = z.object(
  insertRoleSchema.pick({ roleCode: true, roleName: true, roleKind: true, status: true, description: true }).shape,
);

export const RoleCreateDtoSchema = z.union([
  RoleCreateFieldsSchema.extend({
    roleType: z.literal(RoleType.Client).optional(),
    clientCode: z.string().min(1).max(64),
    roleCode: RoleCreateFieldsSchema.shape.roleCode.refine(
      (code) => !code.startsWith(GLOBAL_ROLE_PREFIX),
      "global: 前缀仅用于全局角色",
    ),
  }).strict(),
  RoleCreateFieldsSchema.extend({
    roleType: z.literal(RoleType.Global),
    roleCode: RoleCreateFieldsSchema.shape.roleCode.refine(
      isGlobalRoleCode,
      "全局角色编码必须包含 global: 前缀和非空后缀",
    ),
  }).strict(),
]);

export const RoleInclusionEndpointDtoSchema = RoleDtoSchema.pick({
  id: true,
  roleCode: true,
  roleName: true,
  roleType: true,
  status: true,
}).extend({ client: RoleClientSummaryDtoSchema.nullable() });

export const AdminRoleDetailDtoSchema = RoleDetailDtoSchema.extend({
  members: z.array(RoleInclusionEndpointDtoSchema),
  containers: z.array(RoleInclusionEndpointDtoSchema),
});

const RoleInclusionPatchSchema = z
  .strictObject({
    addRoleIds: z.array(z.int32().positive()),
    removeRoleIds: z.array(z.int32().positive()),
  })
  .refine(({ addRoleIds, removeRoleIds }) => {
    const removed = new Set(removeRoleIds);
    return !addRoleIds.some((id) => removed.has(id));
  }, "同一角色不能同时加入和移除");

export const RoleUpdateDtoSchema = z
  .object(
    updateRoleSchema.pick({
      roleName: true,
      description: true,
      status: true,
    }).shape,
  )
  .extend({ inclusions: RoleInclusionPatchSchema.optional() })
  .strict();

export const RoleStatusUpdateDtoSchema = z.object({
  status: z.enum(RoleStatus),
});

export const RoleAssignmentPaginationQueryDtoSchema = createPageQuerySchema(
  z.object({
    fuzzyConditions: z.object({
      text: z.string().optional(),
    }),
    exactConditions: z.object({
      targetType: z.enum(RoleAssignmentTargetType).optional(),
      includeDescendants: z.boolean().optional(),
    }),
  }),
);

export const RoleAssignmentCreateDtoSchema = z
  .object({
    targetType: z.enum(RoleAssignmentTargetType),
    orgCode: z.string().min(1).max(128).optional(),
    posCode: z.string().min(1).max(64).optional(),
    employmentId: z.number().int().positive().optional(),
    includeDescendants: z.boolean().optional(),
  })
  .strict()
  .superRefine((dto, ctx) => {
    if (dto.targetType === RoleAssignmentTargetType.Organization && dto.orgCode === undefined) {
      ctx.addIssue({ code: "custom", path: ["orgCode"], message: "组织分配必须提供 orgCode" });
    }
    if (dto.targetType === RoleAssignmentTargetType.Position && dto.posCode === undefined) {
      ctx.addIssue({ code: "custom", path: ["posCode"], message: "岗位分配必须提供 posCode" });
    }
    if (dto.targetType === RoleAssignmentTargetType.Employment && dto.employmentId === undefined) {
      ctx.addIssue({ code: "custom", path: ["employmentId"], message: "任职分配必须提供 employmentId" });
    }
    if (dto.targetType !== RoleAssignmentTargetType.Organization && dto.includeDescendants === true) {
      ctx.addIssue({ code: "custom", path: ["includeDescendants"], message: "includeDescendants 仅适用于组织分配" });
    }
  });

export const RoleAssignmentScopeUpdateDtoSchema = z.object({
  includeDescendants: z.boolean(),
});
