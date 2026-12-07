import { z } from "zod";

export enum OrganizationResponsibilityAssignmentCardinality {
  Single = "single",
  Multiple = "multiple",
}

export const OrganizationResponsibilityTypeCodeSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/u, "编码须以小写字母开头，仅含小写字母、数字和下划线，最多 64 个字符");

const ResponsibilityTypeTextSchema = z
  .string()
  .refine((text) => !text.includes("\0") && !/[\uD800-\uDFFF]/u.test(text), "文本包含无效字符");

export const OrganizationResponsibilityTypeNameSchema = ResponsibilityTypeTextSchema.trim().min(1).max(128);
export const OrganizationResponsibilityTypeDescriptionSchema = ResponsibilityTypeTextSchema.max(1024).nullable();

export const OrganizationResponsibilityTypeSchema = z.object({
  code: OrganizationResponsibilityTypeCodeSchema,
  name: OrganizationResponsibilityTypeNameSchema,
  description: OrganizationResponsibilityTypeDescriptionSchema,
  assignmentCardinality: z.enum(OrganizationResponsibilityAssignmentCardinality),
  displayOrder: z.int32(),
  enabled: z.boolean(),
});

export type OrganizationResponsibilityTypeCode = z.infer<typeof OrganizationResponsibilityTypeCodeSchema>;
