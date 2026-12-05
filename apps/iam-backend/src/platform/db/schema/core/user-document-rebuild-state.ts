import { type Json, sql } from "drizzle-orm";
import { bigint, check, index, integer, jsonb, snakeCase, text, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { createInsertSchema, createSelectSchema, createUpdateSchema } from "drizzle-orm/zod";
import { z } from "zod";
import { type DocumentRebuildRequest, DocumentWorkStatus, documentWorkProcessingCheck } from "../_shared/document-work";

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

export { DocumentWorkStatus as UserDocumentWorkStatus };

export const UserDocumentRebuildReasonSchema = z.enum(UserDocumentRebuildReason);
export const UserDocumentWorkStatusSchema = z.enum(DocumentWorkStatus);

export const userDocumentRebuildStates = snakeCase.table(
  "user_document_rebuild_state",
  {
    userId: integer().primaryKey(),
    version: bigint("version", { mode: "string" }).notNull().default("1"),
    status: varchar({ length: 20 }).$type<DocumentWorkStatus>().notNull().default(DocumentWorkStatus.Pending),
    reasonCodes: jsonb().$type<UserDocumentRebuildReason[]>().notNull().default([]),
    dirtyAt: timestamp().notNull().defaultNow(),
    processingStartedAt: timestamp(),
    processingToken: uuid(),
    processedAt: timestamp(),
    attempts: integer().notNull().default(0),
    lastError: text(),
    lastJobId: varchar({ length: 255 }),
    requestId: varchar({ length: 128 }),
    traceId: varchar({ length: 128 }),
    postPublicationVersion: bigint({ mode: "string" }),
    postPublicationStatus: text().$type<DocumentWorkStatus>(),
    postPublicationToken: uuid(),
    postPublicationStartedAt: timestamp(),
    postPublicationCompletedAt: timestamp(),
    postPublicationError: text(),
    postPublicationAttempts: integer().notNull().default(0),
    createTime: timestamp("created_at").notNull().defaultNow(),
    updateTime: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("user_document_rebuild_state_status_idx").on(table.status),
    index("user_document_rebuild_state_status_dirty_at_idx").on(table.status, table.dirtyAt),
    index("user_document_rebuild_state_status_processing_started_at_idx").on(table.status, table.processingStartedAt),
    index("user_document_rebuild_state_post_publication_idx").on(
      table.postPublicationStatus,
      table.postPublicationStartedAt,
    ),
    check("user_document_rebuild_state_version_positive_check", sql`${table.version} > 0`),
    documentWorkProcessingCheck("user_document_rebuild_state_processing_check", table),
    check(
      "user_document_rebuild_state_post_publication_check",
      sql`(${table.postPublicationStatus} IS NULL AND ${table.postPublicationVersion} IS NULL AND ${table.postPublicationToken} IS NULL AND ${table.postPublicationStartedAt} IS NULL) OR (${table.postPublicationStatus} IS NOT NULL AND ${table.postPublicationVersion} IS NOT NULL AND ${table.postPublicationVersion} > 0 AND ${table.postPublicationStatus} IN ('pending','processing','processed','failed') AND ((${table.postPublicationStatus} = 'processing') = (${table.postPublicationToken} IS NOT NULL AND ${table.postPublicationStartedAt} IS NOT NULL)))`,
    ),
  ],
);

const userDocumentRebuildStateSchemaRefinements = {
  status: () => z.enum(DocumentWorkStatus),
  reasonCodes: () => z.array(z.enum(UserDocumentRebuildReason)),
};

export const selectUserDocumentRebuildStateSchema = createSelectSchema(
  userDocumentRebuildStates,
  userDocumentRebuildStateSchemaRefinements,
);
export const insertUserDocumentRebuildStateSchema = createInsertSchema(
  userDocumentRebuildStates,
  userDocumentRebuildStateSchemaRefinements,
).omit({ createTime: true, updateTime: true });
export const updateUserDocumentRebuildStateSchema = createUpdateSchema(
  userDocumentRebuildStates,
  userDocumentRebuildStateSchemaRefinements,
).omit({ userId: true, createTime: true, updateTime: true });

export type UserDocumentRebuildState = z.infer<typeof selectUserDocumentRebuildStateSchema>;

export const userDocumentOutboxEntries = snakeCase.table(
  "user_document_outbox",
  {
    id: uuid().primaryKey(),
    source: jsonb().$type<Json>().notNull(),
    status: text().$type<DocumentWorkStatus>().notNull().default("pending"),
    processingToken: uuid(),
    processingStartedAt: timestamp(),
    attempts: integer().notNull().default(0),
    lastError: text(),
    rebuildRequests: jsonb().$type<DocumentRebuildRequest[]>().notNull().default([]),
    createdAt: timestamp().notNull().defaultNow(),
    processedAt: timestamp(),
    updatedAt: timestamp().notNull().defaultNow(),
  },
  (table) => [
    index("user_document_outbox_status_created_at_idx").on(table.status, table.createdAt),
    index("user_document_outbox_processing_idx").on(table.status, table.processingStartedAt),
    index("user_document_outbox_source_gin_idx").using("gin", table.source),
    check("user_document_outbox_status_check", sql`${table.status} IN ('pending','processing','processed','failed')`),
    documentWorkProcessingCheck("user_document_outbox_processing_check", table),
    check("user_document_outbox_source_object_check", sql`jsonb_typeof(${table.source}) = 'object'`),
    check("user_document_outbox_requests_array_check", sql`jsonb_typeof(${table.rebuildRequests}) = 'array'`),
    check("user_document_outbox_attempts_check", sql`${table.attempts} >= 0`),
  ],
);

export const selectUserDocumentOutboxEntrySchema = createSelectSchema(userDocumentOutboxEntries);
