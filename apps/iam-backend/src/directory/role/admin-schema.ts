import { createStatusField } from "@backend/directory/admin/create-status";
import { DomainBusinessError, DomainHttpStatus } from "@backend/directory/domain";
import { GenericClientRecordSchema } from "@backend/directory/domain/client";
import {
  GLOBAL_ROLE_PREFIX,
  isGlobalRoleCode,
  RoleAssignmentTargetType,
  RoleKind,
  RoleStatus,
  RoleType,
} from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { z } from "zod";

const int32 = z.int().min(-2_147_483_648).max(2_147_483_647);

export const RoleClientSummaryDtoSchema = GenericClientRecordSchema.pick({
  id: true,
  clientCode: true,
  clientName: true,
  status: true,
});

export const RoleDtoSchema = z.object({
  id: int32,
  roleCode: z.string().max(64),
  description: z.string().max(500).nullable(),
  clientId: int32.nullable(),
  status: z.enum(RoleStatus),
  createTime: z.date(),
  updateTime: z.date(),
  isDelete: z.boolean(),
  roleName: z.string().max(128),
  roleKind: z.enum(RoleKind),
  roleType: z.enum(RoleType),
  client: RoleClientSummaryDtoSchema.nullable(),
  assignmentCount: z.number().int().nonnegative().default(0),
});

export const RoleAssignmentTargetSummaryDtoSchema = z.object({
  id: z.number().int().positive(),
  code: z.string().min(1),
  name: z.string().min(1),
  status: z.number().int().nullable().default(null),
  description: z.string().nullable().default(null),
});

export const RoleAssignmentDtoSchema = z.object({
  id: int32,
  roleId: int32,
  targetType: z.enum(RoleAssignmentTargetType),
  targetId: int32,
  includeDescendants: z.boolean(),
  createTime: z.date(),
  updateTime: z.date(),
  target: RoleAssignmentTargetSummaryDtoSchema,
});

export function toRoleDto(input: unknown) {
  return RoleDtoSchema.parse(input);
}

export function toRoleAssignmentDto(input: unknown) {
  return RoleAssignmentDtoSchema.parse(input);
}

export class RoleNotFoundError extends DomainBusinessError {
  constructor(message: string = "角色不存在") {
    super(message, {
      code: DirectoryErrorCode.RoleNotFound,
      httpStatus: DomainHttpStatus.NotFound,
    });
  }
}

export class RoleCodeExistsError extends DomainBusinessError {
  constructor(message: string = "角色编码已存在") {
    super(message, {
      code: DirectoryErrorCode.RoleCodeExists,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class RoleHasAssignmentError extends DomainBusinessError {
  constructor(message: string = "角色仍存在分配，无法删除") {
    super(message, {
      code: DirectoryErrorCode.RoleHasAssignment,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class RoleAssignmentExistsError extends DomainBusinessError {
  constructor(message: string = "角色分配已存在") {
    super(message, {
      code: DirectoryErrorCode.RoleAssignmentExists,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class InvalidRoleAssignmentScopeError extends DomainBusinessError {
  constructor(message: string = "角色分配作用范围非法") {
    super(message, {
      code: DirectoryErrorCode.InvalidRoleAssignmentScope,
      httpStatus: DomainHttpStatus.BadRequest,
    });
  }
}

export class RoleAssignmentTargetNotFoundError extends DomainBusinessError {
  constructor(message: string = "角色分配目标不存在或不可用") {
    super(message, {
      code: DirectoryErrorCode.RoleAssignmentTargetNotFound,
      httpStatus: DomainHttpStatus.NotFound,
    });
  }
}

export type RoleAssignmentTargetSummaryDto = z.infer<typeof RoleAssignmentTargetSummaryDtoSchema>;
export type RoleAssignmentDto = z.infer<typeof RoleAssignmentDtoSchema>;

export const RolePaginationQueryDtoSchema = z.object({
  conditions: z.object({
    fuzzyConditions: z.object({
      text: z.string().optional(),
    }),
    exactConditions: z.object({
      clientCode: z.string().optional(),
      roleType: z.enum(RoleType).optional(),
      status: z.enum(RoleStatus).optional(),
    }),
  }),
  pageNum: z.int().positive().default(1),
  pageSize: z.int().positive().default(10),
});

const RoleCreateFieldsSchema = z.object({
  status: createStatusField(RoleDtoSchema.shape.status),
  roleCode: RoleDtoSchema.shape.roleCode,
  roleName: RoleDtoSchema.shape.roleName,
  description: RoleDtoSchema.shape.description.optional(),
  roleKind: RoleDtoSchema.shape.roleKind.optional(),
});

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

export const AdminRoleDetailDtoSchema = RoleDtoSchema.extend({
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

export const RoleUpdateDtoSchema = RoleDtoSchema.pick({ roleName: true, description: true, status: true })
  .partial()
  .extend({ inclusions: RoleInclusionPatchSchema.optional() })
  .strict();

export const RoleStatusUpdateDtoSchema = z.object({
  status: z.enum(RoleStatus),
});

export const RoleAssignmentPaginationQueryDtoSchema = z.object({
  conditions: z.object({
    fuzzyConditions: z.object({
      text: z.string().optional(),
    }),
    exactConditions: z.object({
      targetType: z.enum(RoleAssignmentTargetType).optional(),
      includeDescendants: z.boolean().optional(),
    }),
  }),
  pageNum: z.int().positive().default(1),
  pageSize: z.int().positive().default(10),
});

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

export type RolePaginationQueryDto = z.infer<typeof RolePaginationQueryDtoSchema>;
export type RoleCreateDto = z.infer<typeof RoleCreateDtoSchema>;
export type RoleUpdateDto = z.infer<typeof RoleUpdateDtoSchema>;
export type RoleProfileUpdateDto = Omit<RoleUpdateDto, "inclusions">;
export type RoleInclusionPatch = NonNullable<RoleUpdateDto["inclusions"]>;
export type RoleInclusionEndpointDto = z.infer<typeof RoleInclusionEndpointDtoSchema>;
export type RoleAssignmentPaginationQueryDto = z.infer<typeof RoleAssignmentPaginationQueryDtoSchema>;
export type RoleAssignmentCreateDto = z.infer<typeof RoleAssignmentCreateDtoSchema>;

export type AdminRoleAssignmentRecord = Omit<RoleAssignmentDto, "target">;

export interface AdminRoleCreateRecord {
  roleCode: string;
  roleName: string;
  roleKind: RoleKind;
  roleType: RoleType;
  clientId: number | null;
  status?: RoleStatus;
  description?: string | null;
}

export interface AdminRoleAssignmentCreateRecord {
  roleId: number;
  targetType: RoleAssignmentTargetType;
  targetId: number;
  includeDescendants: boolean;
}
