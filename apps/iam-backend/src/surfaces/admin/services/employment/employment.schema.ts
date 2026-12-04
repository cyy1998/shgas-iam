import { createPageQuerySchema } from "@backend/surfaces/admin/lib/pagination/schema";
import { EmploymentDetailDtoSchema as SharedEmploymentDetailDtoSchema } from "@backend/surfaces/admin/services/employment/contracts";
import { EmploymentDateSchema, EmploymentStatus, OrganizationType } from "@iam/contracts-core";
import { z } from "zod";

export const EmploymentDetailDtoSchema = SharedEmploymentDetailDtoSchema.pick({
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

export {
  EmploymentDetailSchema,
  EmploymentDtoSchema,
  EmploymentSchema,
  toEmploymentDto,
} from "@backend/surfaces/admin/services/employment/contracts";

export const EmploymentAdminPaginationQueryDtoSchema = createPageQuerySchema(
  z.object({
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
);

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
