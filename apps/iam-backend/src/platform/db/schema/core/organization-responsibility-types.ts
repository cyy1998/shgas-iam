import {
  type OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityTypeSchema,
} from "@iam/contracts-core";
import { sql } from "drizzle-orm";
import { boolean, check, integer, snakeCase, text, unique, varchar } from "drizzle-orm/pg-core";
import { createInsertSchema, createSelectSchema, createUpdateSchema } from "drizzle-orm/zod";
import type { z } from "zod";
import { baseColumns } from "../_shared/base-columns";

export const ORGANIZATION_RESPONSIBILITY_TYPE_CODE_UNIQUE = "organization_responsibility_type_code_unique";

export const organizationResponsibilityTypes = snakeCase.table(
  "organization_responsibility_type",
  {
    id: baseColumns.id,
    code: varchar({ length: 64 }).notNull(),
    name: varchar({ length: 128 }).notNull(),
    description: text(),
    assignmentCardinality: varchar({ length: 16 }).$type<OrganizationResponsibilityAssignmentCardinality>().notNull(),
    displayOrder: integer().notNull().default(0),
    enabled: boolean().notNull().default(true),
    createTime: baseColumns.createTime,
    updateTime: baseColumns.updateTime,
  },
  (table) => [
    unique(ORGANIZATION_RESPONSIBILITY_TYPE_CODE_UNIQUE).on(table.code),
    unique("organization_responsibility_type_code_cardinality_unique").on(table.code, table.assignmentCardinality),
    check("organization_responsibility_type_code_check", sql`${table.code} ~ '^[a-z][a-z0-9_]{0,63}$'`),
    check("organization_responsibility_type_name_check", sql`length(btrim(${table.name})) > 0`),
    check(
      "organization_responsibility_type_assignment_cardinality_check",
      sql`${table.assignmentCardinality} IN ('single', 'multiple')`,
    ),
  ],
);

const typeSchemaRefinements = {
  code: () => OrganizationResponsibilityTypeSchema.shape.code,
  name: () => OrganizationResponsibilityTypeSchema.shape.name,
  description: () => OrganizationResponsibilityTypeSchema.shape.description.unwrap(),
  assignmentCardinality: () => OrganizationResponsibilityTypeSchema.shape.assignmentCardinality,
};

export const selectOrganizationResponsibilityTypeSchema = createSelectSchema(
  organizationResponsibilityTypes,
  typeSchemaRefinements,
);
export const insertOrganizationResponsibilityTypeSchema = createInsertSchema(organizationResponsibilityTypes, {
  ...typeSchemaRefinements,
  description: OrganizationResponsibilityTypeSchema.shape.description.optional(),
}).omit({ id: true, createTime: true, updateTime: true });
export const updateOrganizationResponsibilityTypeSchema = createUpdateSchema(
  organizationResponsibilityTypes,
  typeSchemaRefinements,
).omit({ id: true, code: true, createTime: true, updateTime: true });

export type OrganizationResponsibilityTypeRow = z.infer<typeof selectOrganizationResponsibilityTypeSchema>;
