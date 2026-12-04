import { OrganizationSchema } from "@backend/directory/domain/organization";
import { selectEmploymentSchema, selectPositionSchema, selectUserSchema } from "@backend/platform/db/schema/public";
import { EmploymentDateSchema, EmploymentStatus, OrganizationType } from "@iam/contracts-core";
import { z } from "zod";

const PositionDtoSchema = z.object(
  selectPositionSchema.pick({
    id: true,
    posCode: true,
    posName: true,
    status: true,
    description: true,
    isDelete: true,
    createTime: true,
    updateTime: true,
  }).shape,
);

export const EmploymentSchema = z.object(selectEmploymentSchema.shape);
const DbUserSchema = z.object(selectUserSchema.shape).omit({
  subjectIdentifier: true,
  customAttributes: true,
});

const EmploymentUserSummarySchema = DbUserSchema.pick({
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
  user: DbUserSchema,
  organization: EmploymentOrganizationContextSchema,
  position: z.lazy(() => PositionDtoSchema),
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
  const { user, position, organization, ...employment } = EmploymentDetailSchema.parse(input);
  return EmploymentDtoSchema.parse({
    ...employment,
    user: {
      id: user.id,
      username: user.username,
      name: user.name,
      mobile: user.mobile,
      wxId: user.wxId,
    },
    position: {
      id: position.id,
      posCode: position.posCode,
      posName: position.posName,
    },
    organization,
  });
}

const EmploymentDetailWithRolesSchema = EmploymentDtoSchema.extend({
  roles: z.array(z.string()).default([]),
});

export const EmploymentDetailDtoSchema = EmploymentDetailWithRolesSchema.pick({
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
  user: true,
  position: true,
  organization: true,
  roles: true,
}).extend({
  roleNames: z.record(z.string(), z.string()).default({}),
});

export const EmploymentAdminPaginationQueryDtoSchema = z.object({
  conditions: z.object({
    fuzzyConditions: z.object({
      userText: z
        .string()
        .trim()
        .max(128)
        .transform((value) => value || undefined)
        .optional(),
      text: z.string().optional(),
    }),
    exactConditions: z.object({
      usernames: z.array(z.string()).optional(),
      organization: z
        .object({
          orgCodes: z.array(z.string()).optional(),
          matchMode: z.enum(["exact", "subtree", "company"]).default("exact"),
          orgTypes: z.array(z.enum(OrganizationType)).optional(),
        })
        .optional(),
      companyOrgCodes: z.array(z.string()).optional(),
      deptOrgCodes: z.array(z.string()).optional(),
      posCodes: z.array(z.string()).optional(),
      isPrimary: z.boolean().optional(),
      statuses: z.array(z.enum(EmploymentStatus)).optional(),
    }),
  }),
  pageNum: z.int().positive().default(1),
  pageSize: z.int().positive().default(10),
});

const employmentDateInput = EmploymentDateSchema.nullable().optional();

export const EmploymentAdminCreateDtoSchema = z
  .object({
    username: z.string(),
    orgCode: z.string().optional(),
    expectedAncestorOrgCode: z.string().optional(),
    companyOrgCode: z.string().optional(),
    deptOrgCode: z.string().optional(),
    posCode: z.string(),
    isPrimary: z.boolean().optional(),
    startTime: employmentDateInput,
    endTime: employmentDateInput,
    description: z.string().max(500).nullable().optional(),
  })
  .refine((dto) => dto.orgCode !== undefined || dto.deptOrgCode !== undefined, {
    message: "orgCode 或 deptOrgCode 至少提供一个",
  });

export const EmploymentUpdateDtoSchema = z
  .object({
    description: z.string().max(500).nullable().optional(),
    startTime: employmentDateInput,
    endTime: employmentDateInput,
  })
  .strict()
  .refine((dto) => dto.description !== undefined || dto.startTime !== undefined || dto.endTime !== undefined, {
    message: "至少提交一个任职更新字段",
  });

export const EmploymentResumeDtoSchema = z.object({
  expectedAncestorOrgCode: z.string(),
});

export const EmploymentTransferDtoSchema = z
  .object({
    newOrgCode: z.string(),
    expectedAncestorOrgCode: z.string().optional(),
    newPosCode: z.string(),
    isPrimary: z.boolean(),
    endTime: employmentDateInput,
    description: z.string().max(500).nullable().optional(),
  })
  .strict();

export type Employment = z.infer<typeof EmploymentSchema>;
export type EmploymentDetail = z.infer<typeof EmploymentDetailSchema>;

export type EmploymentAdminPaginationQueryDto = z.infer<typeof EmploymentAdminPaginationQueryDtoSchema>;
export type EmploymentUpdateDto = z.infer<typeof EmploymentUpdateDtoSchema>;
