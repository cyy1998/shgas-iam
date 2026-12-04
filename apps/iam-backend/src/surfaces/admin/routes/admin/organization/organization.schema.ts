import { OrganizationDtoSchema as BaseOrganizationDtoSchema } from "@backend/surfaces/admin/services/organization/organization.schema";
import { CustomAttributeDefinitionSchema, CustomAttributeValuesSchema } from "@iam/contracts-core/custom-attributes";
import { AdminOrganizationAllowedActionsSchema } from "@iam/contracts-directory";
import { z } from "zod";

const OrganizationDtoSchema = BaseOrganizationDtoSchema.extend({
  isLeaf: BaseOrganizationDtoSchema.shape.isLeaf.clone(),
  parentCode: BaseOrganizationDtoSchema.shape.parentCode.clone(),
  parentName: BaseOrganizationDtoSchema.shape.parentName.clone(),
});

export const OrganizationCreatedVoSchema = OrganizationDtoSchema.extend({
  customAttributes: CustomAttributeValuesSchema.optional(),
});

export const OrganizationVoSchema = OrganizationDtoSchema.extend({
  statusText: z.string(),
  childrenCount: z.number(),
});

export const OrganizationDetailVoSchema = OrganizationVoSchema.extend({
  customAttributes: CustomAttributeValuesSchema.optional(),
  customAttributeDefinitions: z.array(CustomAttributeDefinitionSchema).optional(),
  employmentCount: z.number(),
  allowedActions: AdminOrganizationAllowedActionsSchema,
});
