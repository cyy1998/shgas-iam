import { OrganizationLevel, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { type CustomAttributeValues, CustomAttributeValuesSchema } from "@iam/contracts-core/custom-attributes";
import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, snakeCase, text, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema, createSelectSchema, createUpdateSchema } from "drizzle-orm/zod";
import { z } from "zod";
import { baseColumns } from "../_shared/base-columns";

export const ORGANIZATION_CODE_UNIQUE_INDEX = "organization_org_code_non_deleted_idx";

export const organizations = snakeCase.table(
  "organization",
  {
    id: baseColumns.id,
    orgCode: text().notNull(),
    orgName: text().notNull(),
    parentId: integer().notNull().default(-1),
    businessParentId: integer().notNull().default(-1),
    path: text().notNull(),
    level: integer().$type<OrganizationLevel>().notNull(),
    orgType: text().$type<OrganizationType>().notNull(),
    orderNum: integer().notNull().default(0),
    isVirtual: boolean().notNull().default(false),
    isEntity: boolean().notNull().default(false),
    customAttributes: jsonb().$type<CustomAttributeValues>().notNull().default(sql`'{}'::jsonb`),
    status: integer().$type<OrganizationStatus>().notNull().default(OrganizationStatus.Enable),
    isDelete: baseColumns.isDelete,
    createTime: baseColumns.createTime,
    updateTime: baseColumns.updateTime,
  },
  (table) => [
    uniqueIndex(ORGANIZATION_CODE_UNIQUE_INDEX).on(table.orgCode).where(sql`${table.isDelete} = false`),
    index("idx_parentId").on(table.parentId),
    check("organization_custom_attributes_object_check", sql`jsonb_typeof(${table.customAttributes}) = 'object'`),
  ],
);

const organizationSchemaRefinements = {
  customAttributes: () => CustomAttributeValuesSchema,
  level: () => z.enum(OrganizationLevel),
  orgType: () => z.enum(OrganizationType),
  status: () => z.enum(OrganizationStatus),
};

export const selectOrganizationSchema = createSelectSchema(organizations, organizationSchemaRefinements);
export const insertOrganizationSchema = createInsertSchema(organizations, organizationSchemaRefinements).omit({
  id: true,
  createTime: true,
  updateTime: true,
  isDelete: true,
});
export const updateOrganizationSchema = createUpdateSchema(organizations, organizationSchemaRefinements).omit({
  id: true,
  createTime: true,
  updateTime: true,
  isDelete: true,
});

export type Organization = z.infer<typeof selectOrganizationSchema>;
