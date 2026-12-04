import { isDeepStrictEqual } from "node:util";
import type { Database } from "@backend/platform/db";
import {
  organizationDocumentOutboxEntries,
  organizationDocumentRebuildStates,
  organizationDocuments,
  organizations,
} from "@backend/platform/db/schema/public";
import { asc, sql } from "drizzle-orm";
import { ZodError, z } from "zod";
import {
  organizationDocumentColumns,
  organizationDocumentRowColumns,
  organizationDocumentRowSelection,
  parseOrganizationDocumentRow,
} from "../columns";
import { ORGANIZATION_DOCUMENT_SCHEMA_VERSION, type OrganizationDocument } from "../schema";
import { OrganizationRebuildJobPayloadSchema } from "../work.types";
import { createOrganizationDocumentSourceReader, OrganizationDocumentSourceIntegrityError } from "./builder";

export interface OrganizationDocumentVerificationFailure {
  code: string;
  count: number;
  organizationIds: number[];
  outboxIds: string[];
  constraints?: string[];
}

export interface OrganizationDocumentVerificationReport {
  version: 1;
  schemaVersion: number;
  verifiedAt: string;
  status: "passed" | "failed";
  counts: {
    organizations: number;
    deletedOrganizations: number;
    documents: number;
    visibleDocuments: number;
    tombstones: number;
    rebuildStates: number;
    outbox: number;
  };
  failures: OrganizationDocumentVerificationFailure[];
}

export function createOrganizationDocumentVerifier(input: { db: Database; clock?: { nowDate: () => Date } }) {
  return {
    async verify(options: { signal?: AbortSignal } = {}): Promise<OrganizationDocumentVerificationReport> {
      const { signal } = options;
      signal?.throwIfAborted();
      return await input.db.transaction(
        async (tx) => {
          const source = await tx.select().from(organizations).orderBy(asc(organizations.id));
          signal?.throwIfAborted();
          const documents = await tx.select(organizationDocumentRowSelection).from(organizationDocuments);
          signal?.throwIfAborted();
          const dirty = await tx.select().from(organizationDocumentRebuildStates);
          signal?.throwIfAborted();
          const changes = await tx.select().from(organizationDocumentOutboxEntries);
          signal?.throwIfAborted();
          const documentIds = new Set(documents.map((row) => row.organizationId));
          const dirtyIds = new Set(dirty.map((row) => row.organizationId));
          const failures: OrganizationDocumentVerificationFailure[] = [];
          const checks = await tx.execute<{ name: string }>(sql`
            SELECT conname AS name FROM pg_constraint
            WHERE conrelid = to_regclass('organization_document') AND contype = 'c' AND convalidated AND conenforced
          `);
          signal?.throwIfAborted();
          const validated = new Set(checks.map(({ name }) => name));
          const missingConstraints = [
            "organization_document_organization_id_positive_check",
            "organization_document_schema_version_positive_check",
            "organization_document_source_version_positive_check",
            "organization_document_v2_visibility_check",
            "organization_document_custom_attributes_check",
          ].filter((name) => !validated.has(name));
          if (missingConstraints.length)
            failures.push({
              code: "document-constraint-missing",
              count: missingConstraints.length,
              organizationIds: [],
              outboxIds: [],
              constraints: missingConstraints,
            });
          for (const [code, ids] of [
            ["missing-document", documentIds],
            ["missing-rebuild-state", dirtyIds],
          ] as const) {
            const organizationIds = source.filter((row) => !ids.has(row.id)).map((row) => row.id);
            if (organizationIds.length)
              failures.push({ code, count: organizationIds.length, organizationIds, outboxIds: [] });
          }
          const schemaMismatch = documents
            .filter((row) => row.schemaVersion !== ORGANIZATION_DOCUMENT_SCHEMA_VERSION)
            .map((row) => row.organizationId)
            .sort((a, b) => a - b);
          if (schemaMismatch.length)
            failures.push({
              code: "schema-mismatch",
              count: schemaMismatch.length,
              organizationIds: schemaMismatch,
              outboxIds: [],
            });
          const invalidDocument = documents
            .filter((row) => {
              try {
                parseOrganizationDocumentRow(row);
                return false;
              } catch {
                return true;
              }
            })
            .map((row) => row.organizationId)
            .sort((a, b) => a - b);
          if (invalidDocument.length)
            failures.push({
              code: "invalid-document",
              count: invalidDocument.length,
              organizationIds: invalidDocument,
              outboxIds: [],
            });
          const storedById = new Map(documents.map((row) => [row.organizationId, row]));
          const reader = createOrganizationDocumentSourceReader(tx);
          const mismatches: number[] = [];
          const invalidSourcePaths: number[] = [];
          for (const row of source) {
            let expected: OrganizationDocument | null;
            try {
              expected = await reader.readDocument(row.id, signal);
            } catch (error) {
              if (!(error instanceof OrganizationDocumentSourceIntegrityError) && !(error instanceof ZodError))
                throw error;
              invalidSourcePaths.push(row.id);
              continue;
            }
            const stored = storedById.get(row.id);
            if (
              stored &&
              (!isDeepStrictEqual(organizationDocumentRowColumns(stored), organizationDocumentColumns(expected)) ||
                stored.attributesPresent !== (expected?.customAttributes !== undefined))
            )
              mismatches.push(row.id);
          }
          if (mismatches.length)
            failures.push({
              code: "source-mismatch",
              count: mismatches.length,
              organizationIds: mismatches,
              outboxIds: [],
            });
          if (invalidSourcePaths.length)
            failures.push({
              code: "invalid-source-path",
              count: invalidSourcePaths.length,
              organizationIds: invalidSourcePaths,
              outboxIds: [],
            });
          const unprocessedDirty = dirty
            .filter((row) => row.status !== "processed")
            .map((row) => row.organizationId)
            .sort((a, b) => a - b);
          if (unprocessedDirty.length)
            failures.push({
              code: "unprocessed-rebuild-state",
              count: unprocessedDirty.length,
              organizationIds: unprocessedDirty,
              outboxIds: [],
            });
          const dirtyById = new Map(dirty.map((row) => [row.organizationId, row]));
          const versionMismatch = documents
            .filter(
              (row) =>
                dirtyById.has(row.organizationId) && dirtyById.get(row.organizationId)?.version !== row.sourceVersion,
            )
            .map((row) => row.organizationId)
            .sort((a, b) => a - b);
          if (versionMismatch.length)
            failures.push({
              code: "version-mismatch",
              count: versionMismatch.length,
              organizationIds: versionMismatch,
              outboxIds: [],
            });
          const unprocessedChanges = changes.filter((row) => row.status !== "processed");
          if (unprocessedChanges.length)
            failures.push({
              code: "unprocessed-outbox",
              count: unprocessedChanges.length,
              organizationIds: outboxOrganizationIds(unprocessedChanges),
              outboxIds: unprocessedChanges.map((row) => row.id).sort(),
            });
          const invalidDirtyReceipts = dirty
            .filter((row) => row.status === "processed" && !hasCompletedReceipt(row))
            .map((row) => row.organizationId)
            .sort((a, b) => a - b);
          if (invalidDirtyReceipts.length)
            failures.push({
              code: "invalid-rebuild-receipt",
              count: invalidDirtyReceipts.length,
              organizationIds: invalidDirtyReceipts,
              outboxIds: [],
            });
          const requestsByChange = new Map(
            changes.map((row) => [
              row.id,
              z
                .object({ targetId: z.number().int().positive(), version: z.string().regex(/^[1-9]\d*$/u) })
                .array()
                .safeParse(row.rebuildRequests),
            ]),
          );
          const invalidChangeReceipts = changes.filter((row) => {
            if (row.status !== "processed") return false;
            const requests = requestsByChange.get(row.id);
            return (
              !hasCompletedReceipt(row) ||
              !requests?.success ||
              (row.organizationId !== null &&
                !requests.data.some((request) => request.targetId === row.organizationId)) ||
              new Set(requests.data.map((request) => request.targetId)).size !== requests.data.length
            );
          });
          if (invalidChangeReceipts.length)
            failures.push({
              code: "invalid-outbox-receipt",
              count: invalidChangeReceipts.length,
              organizationIds: outboxOrganizationIds(invalidChangeReceipts),
              outboxIds: invalidChangeReceipts.map((row) => row.id).sort(),
            });
          const unfulfilledChanges = changes.filter((row) => {
            const requests = requestsByChange.get(row.id);
            return (
              row.status === "processed" &&
              requests?.success === true &&
              requests.data.some((request) => {
                const work = dirtyById.get(request.targetId);
                const publication = storedById.get(request.targetId);
                return (
                  !work ||
                  !publication ||
                  BigInt(work.version) < BigInt(request.version) ||
                  BigInt(publication.sourceVersion) < BigInt(request.version)
                );
              })
            );
          });
          if (unfulfilledChanges.length)
            failures.push({
              code: "unfulfilled-outbox",
              count: unfulfilledChanges.length,
              organizationIds: outboxOrganizationIds(unfulfilledChanges),
              outboxIds: unfulfilledChanges.map((row) => row.id).sort(),
            });
          const sourceIds = new Set(source.map((row) => row.id));
          for (const [code, rows] of [
            ["orphan-document", documents],
            ["orphan-rebuild-state", dirty],
          ] as const) {
            const organizationIds = rows
              .filter((row) => !sourceIds.has(row.organizationId))
              .map((row) => row.organizationId)
              .sort((a, b) => a - b);
            if (organizationIds.length)
              failures.push({ code, count: organizationIds.length, organizationIds, outboxIds: [] });
          }
          const orphanChanges = changes.filter(
            (row) => row.organizationId !== null && !sourceIds.has(row.organizationId),
          );
          if (orphanChanges.length)
            failures.push({
              code: "orphan-outbox",
              count: orphanChanges.length,
              organizationIds: outboxOrganizationIds(orphanChanges),
              outboxIds: orphanChanges.map((row) => row.id).sort(),
            });
          signal?.throwIfAborted();
          return {
            version: 1,
            schemaVersion: ORGANIZATION_DOCUMENT_SCHEMA_VERSION,
            verifiedAt: (input.clock?.nowDate() ?? new Date()).toISOString(),
            status: failures.length ? "failed" : "passed",
            counts: {
              organizations: source.length,
              deletedOrganizations: source.filter((row) => row.isDelete).length,
              documents: documents.length,
              visibleDocuments: documents.filter((row) => row.searchVisible).length,
              tombstones: documents.filter((row) => !row.searchVisible).length,
              rebuildStates: dirty.length,
              outbox: changes.length,
            },
            failures,
          };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
    },
  };
}

function outboxOrganizationIds(changes: readonly { organizationId: number | null }[]) {
  const ids = changes.flatMap(({ organizationId }) => (organizationId === null ? [] : [organizationId]));
  return [...new Set(ids)].sort((left, right) => left - right);
}

function hasCompletedReceipt(row: {
  processedAt: Date | null;
  processingToken: string | null;
  processingStartedAt: Date | null;
  lastError: string | null;
}) {
  return (
    row.processedAt !== null &&
    row.processingToken === null &&
    row.processingStartedAt === null &&
    row.lastError === null
  );
}

export type OrganizationDocumentVerifier = ReturnType<typeof createOrganizationDocumentVerifier>;
