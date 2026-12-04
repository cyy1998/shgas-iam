import type { Json } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, jsonb, snakeCase, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { createSelectSchema } from "drizzle-orm/zod";
import { z } from "zod";
import { byteOrderedText } from "../_shared/byte-ordered-columns";

export type OrganizationDocumentWorkStatus = "pending" | "processing" | "processed" | "failed";
export type OrganizationDocumentSourceScope = "self" | "subtree";
export type OrganizationDocumentRebuildRequest = { targetId: number; version: string };

export const organizationDocumentOutboxEntries = snakeCase.table(
  "organization_document_outbox",
  {
    id: uuid().primaryKey(),
    organizationId: integer(),
    scope: text().$type<OrganizationDocumentSourceScope>(),
    attributeCode: text(),
    status: text().$type<OrganizationDocumentWorkStatus>().notNull().default("pending"),
    processingToken: uuid(),
    processingStartedAt: timestamp(),
    attempts: integer().notNull().default(0),
    lastError: text(),
    rebuildRequests: jsonb().$type<OrganizationDocumentRebuildRequest[]>().notNull().default([]),
    createdAt: timestamp().notNull().defaultNow(),
    processedAt: timestamp(),
    updatedAt: timestamp().notNull().defaultNow(),
  },
  (table) => [
    index("organization_document_outbox_status_created_at_idx").on(table.status, table.createdAt),
    index("organization_document_outbox_status_processing_started_at_idx").on(table.status, table.processingStartedAt),
    check("organization_document_outbox_organization_id_positive_check", sql`${table.organizationId} > 0`),
    check("organization_document_outbox_scope_check", sql`${table.scope} IN ('self', 'subtree')`),
    check(
      "organization_document_outbox_status_check",
      sql`${table.status} IN ('pending', 'processing', 'processed', 'failed')`,
    ),
    check(
      "organization_document_outbox_source_check",
      sql`(
        ${table.organizationId} IS NOT NULL AND ${table.scope} IS NOT NULL AND ${table.attributeCode} IS NULL
      ) OR (
        ${table.organizationId} IS NULL AND ${table.scope} IS NULL AND ${table.attributeCode} IS NOT NULL
        AND ${table.attributeCode} ~ '^[a-z][a-z0-9_]{0,63}$'
      )`,
    ),
    check("organization_document_outbox_attempts_check", sql`${table.attempts} >= 0`),
    check(
      "organization_document_outbox_processing_check",
      sql`(${table.status} = 'processing') = (${table.processingToken} IS NOT NULL AND ${table.processingStartedAt} IS NOT NULL)`,
    ),
    check("organization_document_outbox_requests_array_check", sql`jsonb_typeof(${table.rebuildRequests}) = 'array'`),
  ],
);

export const organizationDocumentRebuildStates = snakeCase.table(
  "organization_document_rebuild_state",
  {
    organizationId: integer().primaryKey(),
    version: bigint({ mode: "string" }).notNull().default("1"),
    status: text().$type<OrganizationDocumentWorkStatus>().notNull().default("pending"),
    processingToken: uuid(),
    processingStartedAt: timestamp(),
    attempts: integer().notNull().default(0),
    lastError: text(),
    dirtyAt: timestamp().notNull().defaultNow(),
    processedAt: timestamp(),
    updatedAt: timestamp().notNull().defaultNow(),
  },
  (table) => [
    index("organization_document_rebuild_state_status_dirty_at_idx").on(table.status, table.dirtyAt),
    index("organization_document_rebuild_state_processing_idx").on(table.status, table.processingStartedAt),
    check("organization_document_rebuild_state_target_positive_check", sql`${table.organizationId} > 0`),
    check("organization_document_rebuild_state_version_positive_check", sql`${table.version} > 0`),
    check(
      "organization_document_rebuild_state_status_check",
      sql`${table.status} IN ('pending', 'processing', 'processed', 'failed')`,
    ),
    check("organization_document_rebuild_state_attempts_check", sql`${table.attempts} >= 0`),
    check(
      "organization_document_rebuild_state_processing_check",
      sql`(${table.status} = 'processing') = (${table.processingToken} IS NOT NULL AND ${table.processingStartedAt} IS NOT NULL)`,
    ),
  ],
);

export const organizationDocuments = snakeCase.table(
  "organization_document",
  {
    organizationId: integer().primaryKey(),
    schemaVersion: integer().notNull(),
    sourceVersion: bigint({ mode: "string" }).notNull(),
    searchVisible: boolean().notNull(),
    rebuiltAt: timestamp().notNull().defaultNow(),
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
    index("organization_document_visible_schema_idx").on(table.searchVisible, table.schemaVersion),
    index("organization_document_code_idx").on(table.code).where(sql`${table.searchVisible}`),
    index("organization_document_path_codes_gin_idx").using("gin", table.pathCodes),
    check("organization_document_organization_id_positive_check", sql`${table.organizationId} > 0`),
    check("organization_document_schema_version_positive_check", sql`${table.schemaVersion} > 0`),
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

export const selectOrganizationDocumentOutboxEntrySchema = createSelectSchema(organizationDocumentOutboxEntries);
export const selectOrganizationDocumentRebuildStateSchema = createSelectSchema(organizationDocumentRebuildStates);
export const selectOrganizationDocumentSchema = createSelectSchema(organizationDocuments, {
  code: () => z.string(),
  name: () => z.string(),
  type: () => z.string(),
});
