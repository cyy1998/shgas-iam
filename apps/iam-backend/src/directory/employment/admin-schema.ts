import { EmploymentDateSchema, EmploymentStatus, OrganizationType } from "@iam/contracts-core";
import { z } from "zod";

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
const employmentDescriptionInput = z.string().max(500).nullable().optional();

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
    description: employmentDescriptionInput,
  })
  .refine((dto) => dto.orgCode !== undefined || dto.deptOrgCode !== undefined, {
    message: "orgCode 或 deptOrgCode 至少提供一个",
  });

export const EmploymentUpdateDtoSchema = z
  .object({
    description: employmentDescriptionInput,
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
    description: employmentDescriptionInput,
  })
  .strict();

export type EmploymentAdminPaginationQueryDto = z.infer<typeof EmploymentAdminPaginationQueryDtoSchema>;
export type EmploymentUpdateDto = z.infer<typeof EmploymentUpdateDtoSchema>;
