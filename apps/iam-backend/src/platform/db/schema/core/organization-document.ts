import type { Json } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, jsonb, snakeCase, text, timestamp } from "drizzle-orm/pg-core";
import { createSelectSchema } from "drizzle-orm/zod";
import { z } from "zod";
import { byteOrderedText } from "../_shared/byte-ordered-columns";

export type OrganizationDocumentSourceScope = "self" | "subtree";

export const organizationDocuments = snakeCase.table(
  "organization_document",
  {
    organizationId: integer().primaryKey(),
    requestedVersion: bigint({ mode: "string" }).notNull(),
    dirtyAt: timestamp(),
    schemaVersion: integer(),
    sourceVersion: bigint({ mode: "string" }),
    searchVisible: boolean().notNull(),
    rebuiltAt: timestamp(),
    code: byteOrderedText(),
    name: byteOrderedText(),
    type: byteOrderedText(),
    level: integer(),
    status: integer(),
    isVirtual: boolean(),
    isEntity: boolean(),
    path: jsonb().$type<Json>(),
    customAttributes: jsonb().$type<Json>(),
    pathCodes: text().array(),
  },
  (table) => [
    index("organization_document_dirty_at_idx")
      .on(table.dirtyAt, table.organizationId)
      .where(sql`${table.dirtyAt} IS NOT NULL`),
    index("organization_document_visible_schema_idx").on(table.searchVisible, table.schemaVersion),
    index("organization_document_code_idx").on(table.code).where(sql`${table.searchVisible}`),
    index("organization_document_path_codes_gin_idx").using("gin", table.pathCodes),
    check("organization_document_organization_id_positive_check", sql`${table.organizationId} > 0`),
    check("organization_document_schema_version_positive_check", sql`${table.schemaVersion} > 0`),
    check(
      "organization_document_requested_version_check",
      sql`${table.requestedVersion} > 0 AND ${table.sourceVersion} <= ${table.requestedVersion}`,
    ),
    check(
      "organization_document_dirty_at_check",
      sql`(${table.dirtyAt} IS NOT NULL) = (${table.sourceVersion} IS DISTINCT FROM ${table.requestedVersion})`,
    ),
    check(
      "organization_document_publication_check",
      sql`(${table.schemaVersion} IS NULL) = (${table.sourceVersion} IS NULL)
        AND (${table.rebuiltAt} IS NULL) = (${table.sourceVersion} IS NULL)
        AND (${table.sourceVersion} IS NOT NULL OR NOT ${table.searchVisible})`,
    ),
    check("organization_document_source_version_positive_check", sql`${table.sourceVersion} > 0`),
    check(
      "organization_document_v2_visibility_check",
      sql`(CASE WHEN ${table.searchVisible} THEN
        ${table.code} IS NOT NULL AND ${table.name} IS NOT NULL AND ${table.type} IS NOT NULL
        AND ${table.level} IS NOT NULL AND ${table.status} IS NOT NULL
        AND ${table.isVirtual} IS NOT NULL AND ${table.isEntity} IS NOT NULL
        AND ${table.path} IS NOT NULL AND ${table.pathCodes} IS NOT NULL
        AND CASE WHEN jsonb_typeof(${table.path}) = 'array'
          THEN jsonb_array_length(${table.path}) BETWEEN 1 AND 5 ELSE FALSE END
      ELSE
        ${table.code} IS NULL AND ${table.name} IS NULL AND ${table.type} IS NULL
        AND ${table.level} IS NULL AND ${table.status} IS NULL
        AND ${table.isVirtual} IS NULL AND ${table.isEntity} IS NULL
        AND ${table.path} IS NULL AND ${table.pathCodes} IS NULL AND ${table.customAttributes} IS NULL
      END) IS TRUE`,
    ),
    check(
      "organization_document_custom_attributes_check",
      sql`(${table.customAttributes} IS NULL OR
        (jsonb_typeof(${table.customAttributes}) = 'object' AND ${table.customAttributes} <> '{}'::jsonb)) IS TRUE`,
    ),
  ],
);

export const selectOrganizationDocumentSchema = createSelectSchema(organizationDocuments, {
  code: () => z.string(),
  name: () => z.string(),
  type: () => z.string(),
});
