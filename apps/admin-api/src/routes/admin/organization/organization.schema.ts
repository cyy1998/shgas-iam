import { OrganizationDtoSchema as BaseOrganizationDtoSchema } from "@admin-api/services/organization/organization.schema";
import { z } from "@hono/zod-openapi";
import { CustomAttributeDefinitionSchema, CustomAttributeValuesSchema } from "@iam/contracts-core/custom-attributes";
import { AdminOrganizationAllowedActionsSchema } from "@iam/contracts-directory";

const OrganizationDtoSchema = BaseOrganizationDtoSchema.extend({
  isLeaf: BaseOrganizationDtoSchema.shape.isLeaf.clone().openapi({ example: true }),
  parentCode: BaseOrganizationDtoSchema.shape.parentCode.clone().openapi({ example: "SR" }),
  parentName: BaseOrganizationDtoSchema.shape.parentName.clone().openapi({ example: "上海燃气有限公司" }),
}).openapi("OrganizationDto");

export const OrganizationCreatedVoSchema = OrganizationDtoSchema.extend({
  customAttributes: CustomAttributeValuesSchema.optional(),
}).openapi("OrganizationCreatedVo");

export const OrganizationVoSchema = OrganizationDtoSchema.extend({
  statusText: z.string().openapi({ example: "正常" }),
  childrenCount: z.number().openapi({ example: 3 }),
}).openapi("OrganizationVo");

export const OrganizationDetailVoSchema = OrganizationVoSchema.extend({
  customAttributes: CustomAttributeValuesSchema.optional(),
  customAttributeDefinitions: z.array(CustomAttributeDefinitionSchema).optional(),
  employmentCount: z.number().openapi({ example: 12 }),
  allowedActions: AdminOrganizationAllowedActionsSchema,
}).openapi("OrganizationDetailVo");
