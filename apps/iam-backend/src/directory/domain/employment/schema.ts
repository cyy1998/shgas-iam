import { OrganizationSchema } from "@backend/directory/domain/organization";
import { PositionDtoSchema } from "@backend/directory/domain/position/schema";
import { UserSchema } from "@backend/directory/domain/user";
import { EmploymentStatus } from "@iam/contracts-core";
import { z } from "zod";

const int32 = z.int().min(-2_147_483_648).max(2_147_483_647);

export const EmploymentSchema = z.object({
  id: int32,
  userId: int32,
  posId: int32,
  orgId: int32,
  isPrimary: z.boolean(),
  status: z.enum(EmploymentStatus),
  startTime: z.iso.date().nullable(),
  endTime: z.iso.date().nullable(),
  description: z.string().max(500).nullable(),
  isDelete: z.boolean(),
  createTime: z.date(),
  updateTime: z.date(),
});

const EmploymentUserSchema = UserSchema.omit({ subjectIdentifier: true });

const EmploymentUserSummarySchema = EmploymentUserSchema.pick({
  id: true,
  username: true,
  name: true,
  mobile: true,
  wxId: true,
});

const EmploymentPositionSummarySchema = PositionDtoSchema.pick({
  id: true,
  posCode: true,
  posName: true,
});

const EmploymentOrgNodeSchema = OrganizationSchema.pick({
  id: true,
  orgCode: true,
  orgName: true,
  orgType: true,
  level: true,
  parentId: true,
  isVirtual: true,
  isEntity: true,
}).extend({
  pathIndex: z.number().int().nonnegative(),
  distanceToAssignedOrg: z.number().int().nonnegative(),
});

const EmploymentOrganizationContextSchema = z.object({
  assignedOrg: EmploymentOrgNodeSchema,
  fullOrgPath: z.array(EmploymentOrgNodeSchema),
  companyNodes: z.array(EmploymentOrgNodeSchema),
});

const EmploymentDetailSchema = EmploymentSchema.extend({
  user: EmploymentUserSchema,
  organization: EmploymentOrganizationContextSchema,
  position: PositionDtoSchema,
});

export const EmploymentDtoSchema = EmploymentSchema.pick({
  id: true,
  userId: true,
  orgId: true,
  posId: true,
  isPrimary: true,
  status: true,
  startTime: true,
  endTime: true,
  description: true,
  isDelete: true,
  createTime: true,
  updateTime: true,
})
  .extend({
    user: EmploymentUserSummarySchema,
    position: EmploymentPositionSummarySchema,
    organization: EmploymentOrganizationContextSchema,
  })
  .required();

export function toEmploymentDto(input: unknown) {
  return EmploymentDtoSchema.parse(EmploymentDetailSchema.parse(input));
}

export const EmploymentDetailDtoSchema = EmploymentDtoSchema.extend({
  roles: z.array(z.string()).default([]),
  roleNames: z.record(z.string(), z.string()).default({}),
});

export type Employment = z.infer<typeof EmploymentSchema>;
export type EmploymentDetail = z.infer<typeof EmploymentDetailSchema>;
