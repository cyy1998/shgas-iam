import {
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
  type OrganizationResponsibilityTypeCode,
  OrganizationResponsibilityTypeCodeSchema,
} from "@iam/contracts-core";
import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, snakeCase, timestamp, uniqueIndex, varchar } from "drizzle-orm/pg-core";
import { createInsertSchema, createSelectSchema } from "drizzle-orm/zod";
import { z } from "zod";
import { organizationResponsibilityTypes } from "./organization-responsibility-types";

export const organizationResponsibilityAssignments = snakeCase.table(
  "organization_responsibility_assignment",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    employmentId: integer().notNull(),
    typeCode: varchar({ length: 64 }).$type<OrganizationResponsibilityTypeCode>().notNull(),
    openCardinality: varchar({ length: 16 }).$type<OrganizationResponsibilityAssignmentCardinality>(),
    targetOrganizationId: integer().notNull(),
    status: integer().$type<OrganizationResponsibilityAssignmentStatus>().notNull(),
    startTime: timestamp({ withTimezone: true }).notNull(),
    endTime: timestamp({ withTimezone: true }),
    createTime: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updateTime: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    foreignKey({
      name: "org_resp_assignment_type_code_fkey",
      columns: [table.typeCode],
      foreignColumns: [organizationResponsibilityTypes.code],
    }),
    foreignKey({
      name: "org_resp_assignment_open_cardinality_fkey",
      columns: [table.typeCode, table.openCardinality],
      foreignColumns: [organizationResponsibilityTypes.code, organizationResponsibilityTypes.assignmentCardinality],
    }).onUpdate("cascade"),
    uniqueIndex("org_resp_assignment_open_single_unique_idx")
      .on(table.targetOrganizationId, table.typeCode)
      .where(sql`${table.openCardinality} = 'single'`),
    uniqueIndex("org_resp_assignment_open_multiple_unique_idx")
      .on(table.targetOrganizationId, table.typeCode, table.employmentId)
      .where(sql`${table.openCardinality} = 'multiple'`),
    index("org_resp_assignment_open_type_cardinality_idx")
      .on(table.typeCode, table.openCardinality)
      .where(sql`${table.openCardinality} IS NOT NULL`),
    index("organization_responsibility_assignment_employment_id_idx").on(table.employmentId),
    index("org_resp_assignment_target_organization_id_idx").on(table.targetOrganizationId),
    check(
      "organization_responsibility_assignment_open_cardinality_check",
      sql`(
        ${table.status} IN (
          ${OrganizationResponsibilityAssignmentStatus.Enable},
          ${OrganizationResponsibilityAssignmentStatus.Pause}
        )
        AND ${table.openCardinality} IS NOT NULL
        AND ${table.openCardinality} IN ('single', 'multiple')
      ) OR (
        ${table.status} = ${OrganizationResponsibilityAssignmentStatus.Disable}
        AND ${table.openCardinality} IS NULL
      )`,
    ),
    check(
      "organization_responsibility_assignment_status_check",
      sql`${table.status} IN (
        ${OrganizationResponsibilityAssignmentStatus.Enable},
        ${OrganizationResponsibilityAssignmentStatus.Pause},
        ${OrganizationResponsibilityAssignmentStatus.Disable}
      )`,
    ),
    check(
      "organization_responsibility_assignment_period_check",
      sql`(
        ${table.status} IN (
          ${OrganizationResponsibilityAssignmentStatus.Enable},
          ${OrganizationResponsibilityAssignmentStatus.Pause}
        )
        AND ${table.endTime} IS NULL
      ) OR (
        ${table.status} = ${OrganizationResponsibilityAssignmentStatus.Disable}
        AND ${table.endTime} IS NOT NULL
        AND ${table.endTime} >= ${table.startTime}
      )`,
    ),
  ],
);

export const selectOrganizationResponsibilityAssignmentSchema = createSelectSchema(
  organizationResponsibilityAssignments,
  {
    status: () => z.enum(OrganizationResponsibilityAssignmentStatus),
    openCardinality: () => z.enum(OrganizationResponsibilityAssignmentCardinality),
    typeCode: OrganizationResponsibilityTypeCodeSchema,
  },
);

export const insertOrganizationResponsibilityAssignmentSchema = createInsertSchema(
  organizationResponsibilityAssignments,
  {
    status: () => z.enum(OrganizationResponsibilityAssignmentStatus),
    openCardinality: () => z.enum(OrganizationResponsibilityAssignmentCardinality),
    typeCode: OrganizationResponsibilityTypeCodeSchema,
  },
).omit({ createTime: true, updateTime: true });

export type OrganizationResponsibilityAssignment = z.infer<typeof selectOrganizationResponsibilityAssignmentSchema>;
