import {
  AdminRoleDetailDtoSchema,
  RoleAssignmentDtoSchema,
  RoleDtoSchema,
} from "@backend/surfaces/admin/services/role/role.schema";
import type { RoleStatus } from "@iam/contracts-core";
import { RoleAssignmentTargetType, roleStatusToString } from "@iam/contracts-core";
import { z } from "zod";

export const RoleVoSchema = RoleDtoSchema.extend({
  statusText: z.string(),
});

export function toRoleVo(input: unknown) {
  const dto = RoleDtoSchema.parse(input);
  return RoleVoSchema.parse({
    ...dto,
    statusText: roleStatusToString[dto.status as RoleStatus],
  });
}

export const RoleDetailVoSchema = AdminRoleDetailDtoSchema.extend({
  statusText: z.string(),
});

export function toRoleDetailVo(input: unknown) {
  const dto = AdminRoleDetailDtoSchema.parse(input);
  return RoleDetailVoSchema.parse({
    ...dto,
    statusText: roleStatusToString[dto.status as RoleStatus],
  });
}

const targetTypeText: Record<RoleAssignmentTargetType, string> = {
  [RoleAssignmentTargetType.Organization]: "组织",
  [RoleAssignmentTargetType.Position]: "岗位",
  [RoleAssignmentTargetType.Employment]: "任职",
};

export const RoleAssignmentVoSchema = RoleAssignmentDtoSchema.extend({
  targetTypeText: z.string(),
  scopeText: z.string(),
});

export function toRoleAssignmentVo(input: unknown) {
  const dto = RoleAssignmentDtoSchema.parse(input);
  return RoleAssignmentVoSchema.parse({
    ...dto,
    targetTypeText: targetTypeText[dto.targetType as RoleAssignmentTargetType],
    scopeText:
      dto.targetType === RoleAssignmentTargetType.Organization
        ? dto.includeDescendants
          ? "含下级组织"
          : "仅本组织"
        : "仅当前对象",
  });
}
