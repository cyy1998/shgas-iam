import { isDeepStrictEqual } from "node:util";
import type { Database } from "@backend/platform/db";
import { organizationDocuments, organizations } from "@backend/platform/db/schema/public";
import { asc } from "drizzle-orm";
import { ZodError } from "zod";
import { validatedPublicationChecks } from "../../publication-constraints";
import {
  organizationDocumentColumns,
  organizationDocumentRowColumns,
  organizationDocumentRowSelection,
  parseOrganizationDocumentRow,
} from "../columns";
import { ORGANIZATION_DOCUMENT_SCHEMA_VERSION, type OrganizationDocument } from "../schema";
import { createOrganizationDocumentSourceReader, OrganizationDocumentSourceIntegrityError } from "./builder";

export interface OrganizationDocumentVerificationFailure {
  code: string;
  count: number;
  organizationIds: number[];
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
    placeholders: number;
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
          const source = await tx
            .select({ id: organizations.id, isDelete: organizations.isDelete })
            .from(organizations)
            .orderBy(asc(organizations.id));
          signal?.throwIfAborted();
          const documents = await tx
            .select({
              publication: organizationDocumentRowSelection,
              requestedVersion: organizationDocuments.requestedVersion,
            })
            .from(organizationDocuments)
            .orderBy(asc(organizationDocuments.organizationId));
          signal?.throwIfAborted();
          const storedById = new Map(documents.map(({ publication }) => [publication.organizationId, publication]));
          const sourceIds = new Set(source.map((row) => row.id));
          const failures: OrganizationDocumentVerificationFailure[] = [];
          const validated = await validatedPublicationChecks(tx, "organization_document");
          signal?.throwIfAborted();
          const missingConstraints = [
            "organization_document_organization_id_positive_check",
            "organization_document_schema_version_positive_check",
            "organization_document_requested_version_check",
            "organization_document_dirty_at_check",
            "organization_document_publication_check",
            "organization_document_source_version_positive_check",
            "organization_document_v2_visibility_check",
            "organization_document_custom_attributes_check",
          ].filter((name) => !validated.has(name));
          if (missingConstraints.length)
            failures.push({
              code: "document-constraint-missing",
              count: missingConstraints.length,
              organizationIds: [],
              constraints: missingConstraints,
            });
          function report(code: string, organizationIds: number[]) {
            if (organizationIds.length) failures.push({ code, count: organizationIds.length, organizationIds });
          }
          report(
            "missing-document",
            source.filter((row) => !storedById.has(row.id)).map((row) => row.id),
          );
          const orphanIds: number[] = [];
          const unpublished: number[] = [];
          const schemaMismatch: number[] = [];
          const invalidDocument: number[] = [];
          for (const { publication, requestedVersion } of documents) {
            const { organizationId, sourceVersion, schemaVersion } = publication;
            if (!sourceIds.has(organizationId)) orphanIds.push(organizationId);
            if (sourceVersion !== requestedVersion) unpublished.push(organizationId);
            if (sourceVersion === null) continue;
            if (schemaVersion !== ORGANIZATION_DOCUMENT_SCHEMA_VERSION) schemaMismatch.push(organizationId);
            try {
              parseOrganizationDocumentRow(publication);
            } catch {
              invalidDocument.push(organizationId);
            }
          }
          report("orphan-document", orphanIds);
          report("unpublished-version", unpublished);
          report("schema-mismatch", schemaMismatch);
          report("invalid-document", invalidDocument);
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
              stored.sourceVersion !== null &&
              (!isDeepStrictEqual(organizationDocumentRowColumns(stored), organizationDocumentColumns(expected)) ||
                stored.attributesPresent !== (expected?.customAttributes !== undefined))
            )
              mismatches.push(row.id);
          }
          report("source-mismatch", mismatches);
          report("invalid-source-path", invalidSourcePaths);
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
              visibleDocuments: documents.filter(({ publication }) => publication.searchVisible).length,
              tombstones: documents.filter(
                ({ publication }) => publication.sourceVersion !== null && !publication.searchVisible,
              ).length,
              placeholders: documents.filter(({ publication }) => publication.sourceVersion === null).length,
            },
            failures,
          };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
    },
  };
}

export type OrganizationDocumentVerifier = ReturnType<typeof createOrganizationDocumentVerifier>;
