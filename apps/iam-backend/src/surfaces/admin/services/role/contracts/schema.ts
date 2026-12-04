import { selectClientSchema, selectRoleAssignmentSchema, selectRoleSchema } from "@backend/platform/db/schema/public";
import { z } from "zod";

const DbClientSchema = z.object(selectClientSchema.shape);
const DbRoleSchema = z.object(
  selectRoleSchema.pick({
    id: true,
    roleCode: true,
    roleName: true,
    roleKind: true,
    roleType: true,
    clientId: true,
    status: true,
    description: true,
    isDelete: true,
    createTime: true,
    updateTime: true,
  }).shape,
);
const DbRoleAssignmentSchema = z.object(selectRoleAssignmentSchema.shape);

export const RoleClientSummaryDtoSchema = DbClientSchema.pick({
  id: true,
  clientCode: true,
  clientName: true,
  status: true,
});

export const RoleSchema = DbRoleSchema;

export const RoleDtoSchema = RoleSchema.extend({
  client: RoleClientSummaryDtoSchema.nullable(),
  assignmentCount: z.number().int().nonnegative().default(0),
});

export const RoleDetailDtoSchema = RoleDtoSchema;

export const RoleAssignmentTargetSummaryDtoSchema = z.object({
  id: z.number().int().positive(),
  code: z.string().min(1),
  name: z.string().min(1),
  status: z.number().int().nullable().default(null),
  description: z.string().nullable().default(null),
});

export const RoleAssignmentDtoSchema = DbRoleAssignmentSchema.extend({
  target: RoleAssignmentTargetSummaryDtoSchema,
});

export function toRoleDto(input: unknown) {
  return RoleDtoSchema.parse(input);
}

export function toRoleDetailDto(input: unknown) {
  return RoleDetailDtoSchema.parse(input);
}

export function toRoleAssignmentDto(input: unknown) {
  return RoleAssignmentDtoSchema.parse(input);
}
