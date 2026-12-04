import { OrganizationLevel, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { type CustomAttributeValues, CustomAttributeValuesSchema } from "@iam/contracts-core/custom-attributes";
import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, snakeCase, text } from "drizzle-orm/pg-core";
import { createInsertSchema, createSelectSchema, createUpdateSchema } from "drizzle-orm/zod";
import { z } from "zod";
import { baseColumns } from "../_shared/base-columns";

export const organizations = snakeCase.table(
  "organization",
  {
    id: baseColumns.id,
    orgCode: text().notNull().unique(),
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
    index("idx_parentId").on(table.parentId),
    check("organization_custom_attributes_object_check", sql`jsonb_typeof(${table.customAttributes}) = 'object'`),
  ],
);

export const selectOrganizationSchema = createSelectSchema(organizations, {
  customAttributes: () => CustomAttributeValuesSchema,
  level: () => z.enum(OrganizationLevel),
  orgType: () => z.enum(OrganizationType),
  status: () => z.enum(OrganizationStatus),
});
export const insertOrganizationSchema = createInsertSchema(organizations, {
  customAttributes: () => CustomAttributeValuesSchema,
  level: () => z.enum(OrganizationLevel),
  orgType: () => z.enum(OrganizationType),
  status: () => z.enum(OrganizationStatus),
}).omit({ id: true, createTime: true, updateTime: true, isDelete: true });
export const updateOrganizationSchema = createUpdateSchema(organizations, {
  customAttributes: () => CustomAttributeValuesSchema,
  level: () => z.enum(OrganizationLevel),
  orgType: () => z.enum(OrganizationType),
  status: () => z.enum(OrganizationStatus),
}).omit({ id: true, createTime: true, updateTime: true, isDelete: true });

export type Organization = z.infer<typeof selectOrganizationSchema>;
