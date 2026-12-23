import { type Json, sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  snakeCase,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createInsertSchema, createSelectSchema, createUpdateSchema } from "drizzle-orm/zod";
import { z } from "zod";
import { baseColumns } from "../_shared/base-columns";
import { byteOrderedVarchar } from "../_shared/byte-ordered-columns";

export enum UserDocumentRebuildReason {
  UserUpdated = "user-updated",
  EmploymentUpdated = "employment-updated",
  OrganizationResponsibilityAssignmentUpdated = "organization-responsibility-assignment-updated",
  OrganizationUpdated = "organization-updated",
  PositionUpdated = "position-updated",
  CustomAttributeDefinitionUpdated = "custom-attribute-definition-updated",
  RoleUpdated = "role-updated",
  ManualRebuild = "manual-rebuild",
  Backfill = "backfill",
}

export const UserDocumentRebuildReasonSchema = z.enum(UserDocumentRebuildReason);

export const userDocuments = snakeCase.table(
  "user_document",
  {
    userId: integer().primaryKey(),
    subjectIdentifier: uuid(),
    requestedVersion: bigint({ mode: "string" }).notNull(),
    dirtyAt: timestamp(),
    schemaVersion: integer(),
    sourceVersion: bigint({ mode: "string" }),
    publishedAt: timestamp(),
    searchVisible: boolean().notNull(),
    username: byteOrderedVarchar({ length: 64 }),
    name: byteOrderedVarchar({ length: 64 }),
    mobile: byteOrderedVarchar({ length: 20 }),
    wxId: byteOrderedVarchar({ length: 255 }),
    userType: byteOrderedVarchar({ length: 20 }),
    status: integer(),
    customAttributes: jsonb().$type<Json>(),
    publicEmployments: jsonb().$type<Json>(),
    employmentRoles: jsonb().$type<Json>(),
    responsibilityTargetOrgAttrs: jsonb().$type<Json>(),
    orgPathCodes: text().array(),
    roleKeys: text().array(),
    createTime: baseColumns.createTime,
    updateTime: baseColumns.updateTime,
  },
  (table) => [
    index("user_document_dirty_at_idx").on(table.dirtyAt, table.userId).where(sql`${table.dirtyAt} IS NOT NULL`),
    uniqueIndex("user_document_subject_identifier_idx").on(table.subjectIdentifier),
    index("user_document_username_idx").on(table.username, table.userId).where(sql`${table.searchVisible}`),
    index("user_document_schema_version_idx").on(table.schemaVersion),
    index("user_document_org_path_codes_gin_idx").using("gin", table.orgPathCodes),
    index("user_document_role_keys_gin_idx").using("gin", table.roleKeys),
    index("user_document_public_employments_gin_idx").using("gin", table.publicEmployments.op("jsonb_path_ops")),
    check(
      "user_document_requested_version_check",
      sql`${table.requestedVersion} > 0 AND ${table.sourceVersion} <= ${table.requestedVersion}`,
    ),
    check(
      "user_document_dirty_at_check",
      sql`(${table.dirtyAt} IS NOT NULL) = (${table.sourceVersion} IS DISTINCT FROM ${table.requestedVersion})`,
    ),
    check(
      "user_document_publication_check",
      sql`(${table.schemaVersion} IS NULL) = (${table.sourceVersion} IS NULL)
        AND (${table.publishedAt} IS NULL) = (${table.sourceVersion} IS NULL)
        AND (${table.subjectIdentifier} IS NULL) = (${table.sourceVersion} IS NULL)
        AND (${table.sourceVersion} IS NOT NULL OR NOT ${table.searchVisible})`,
    ),
    check("user_document_source_version_positive_check", sql`${table.sourceVersion} > 0`),
    check(
      "user_document_v2_visibility_check",
      sql`(CASE WHEN ${table.searchVisible} THEN
        ${table.username} IS NOT NULL AND ${table.name} IS NOT NULL
        AND ${table.userType} IS NOT NULL AND ${table.status} IS NOT NULL
        AND ${table.orgPathCodes} IS NOT NULL AND ${table.roleKeys} IS NOT NULL
        AND CASE WHEN jsonb_typeof(${table.publicEmployments}) = 'array'
          AND jsonb_typeof(${table.employmentRoles}) = 'object'
          AND ${table.employmentRoles} ? 'global' AND ${table.employmentRoles} ? 'clients'
          AND jsonb_typeof(${table.employmentRoles}->'global') = 'array'
          AND jsonb_typeof(${table.employmentRoles}->'clients') = 'object'
        THEN jsonb_array_length(${table.employmentRoles}->'global') = jsonb_array_length(${table.publicEmployments})
        ELSE FALSE END
      ELSE
        ${table.username} IS NULL AND ${table.name} IS NULL AND ${table.mobile} IS NULL AND ${table.wxId} IS NULL
        AND ${table.userType} IS NULL AND ${table.status} IS NULL AND ${table.customAttributes} IS NULL
        AND ${table.publicEmployments} IS NULL AND ${table.employmentRoles} IS NULL AND ${table.responsibilityTargetOrgAttrs} IS NULL
        AND ${table.orgPathCodes} IS NULL AND ${table.roleKeys} IS NULL
      END) IS TRUE`,
    ),
    check(
      "user_document_custom_attributes_check",
      sql`(${table.customAttributes} IS NULL OR
        (jsonb_typeof(${table.customAttributes}) = 'object' AND ${table.customAttributes} <> '{}'::jsonb)) IS TRUE`,
    ),
    check(
      "user_document_responsibility_target_org_attrs_check",
      sql`(CASE WHEN ${table.responsibilityTargetOrgAttrs} IS NULL THEN TRUE
        WHEN jsonb_typeof(${table.responsibilityTargetOrgAttrs}) = 'array'
        THEN jsonb_array_length(${table.responsibilityTargetOrgAttrs}) > 0 ELSE FALSE END) IS TRUE`,
    ),
  ],
);
const userDocumentTextRefinements = {
  username: () => z.string().max(64),
  name: () => z.string().max(64),
  mobile: () => z.string().max(20),
  wxId: () => z.string().max(255),
  userType: () => z.string().max(20),
};
export const selectUserDocumentSchema = createSelectSchema(userDocuments, userDocumentTextRefinements);
export const insertUserDocumentSchema = createInsertSchema(userDocuments, userDocumentTextRefinements).omit({
  createTime: true,
  updateTime: true,
});
export const updateUserDocumentSchema = createUpdateSchema(userDocuments, userDocumentTextRefinements).omit({
  userId: true,
  createTime: true,
  updateTime: true,
});
export type UserDocumentRow = typeof userDocuments.$inferSelect;
