import { OrganizationResponsibilityTypeCodeSchema, RoleAssignmentTargetType } from "@iam/contracts-core";
import { CustomAttributeCodeSchema, CustomAttributeEntityTypeSchema } from "@iam/contracts-core/custom-attributes";
import { z } from "zod";

const positiveId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const UserDocumentSourceChangeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("user"), userId: positiveId }),
  z.strictObject({ kind: z.literal("employment"), userId: positiveId }),
  z.strictObject({ kind: z.literal("organization-responsibility-assignment"), userId: positiveId }),
  z.strictObject({
    kind: z.literal("organization-responsibility-type"),
    typeCodes: z.array(OrganizationResponsibilityTypeCodeSchema),
  }),
  z.strictObject({ kind: z.literal("organization"), organizationId: positiveId }),
  z.strictObject({ kind: z.literal("position"), positionId: positiveId }),
  z.strictObject({ kind: z.literal("organization-custom-attributes"), organizationId: positiveId }),
  z.strictObject({
    kind: z.literal("custom-attribute-definition"),
    entityType: CustomAttributeEntityTypeSchema,
    attributeCode: CustomAttributeCodeSchema,
  }),
  z.strictObject({ kind: z.literal("role"), roleId: positiveId }),
  z.strictObject({
    kind: z.literal("role-assignment"),
    targetType: z.enum(RoleAssignmentTargetType),
    targetId: positiveId,
  }),
]);
export type UserDocumentSourceChange = z.infer<typeof UserDocumentSourceChangeSchema>;

export const OrganizationDocumentChangedFieldSchema = z.enum([
  "code",
  "name",
  "type",
  "status",
  "isVirtual",
  "isEntity",
  "customAttributes",
]);
export type OrganizationDocumentChangedField = z.infer<typeof OrganizationDocumentChangedFieldSchema>;
export type OrganizationDocumentSourceChange =
  | { kind: "created" | "deleted"; organizationId: number }
  | { kind: "custom-attribute-definition"; attributeCode: string }
  | { kind: "updated"; organizationId: number; changedFields: readonly OrganizationDocumentChangedField[] };
