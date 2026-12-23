import type { Database } from "@backend/platform/db";
import { sql } from "drizzle-orm";
import { createDocumentBatchRebuilder, type DocumentBuildResult } from "../../update";
import { organizationDocumentColumns } from "../columns";
import { ORGANIZATION_DOCUMENT_SCHEMA_VERSION, type OrganizationDocument } from "../schema";
import type { OrganizationDocumentClock } from "../work.types";
import { createOrganizationDocumentSourceReader } from "./builder";

function publicationRow(document: OrganizationDocument | null, rebuiltAt: Date) {
  const values = organizationDocumentColumns(document);
  return {
    schema_version: ORGANIZATION_DOCUMENT_SCHEMA_VERSION,
    rebuilt_at: rebuiltAt,
    search_visible: values.searchVisible,
    code: values.code,
    name: values.name,
    type: values.type,
    level: values.level,
    status: values.status,
    is_virtual: values.isVirtual,
    is_entity: values.isEntity,
    path: values.path ?? undefined,
    custom_attributes: values.customAttributes ?? undefined,
    path_codes: values.pathCodes,
  };
}

export function createOrganizationDocumentProcessor(input: { db: Database; clock: OrganizationDocumentClock }) {
  type Row = ReturnType<typeof publicationRow>;
  return createDocumentBatchRebuilder<Row>({
    kind: "organization",
    db: input.db,
    clock: input.clock,
    batchSize: 100,
    async buildMany(tx, requests, observedAt, signal) {
      const reader = createOrganizationDocumentSourceReader(tx);
      const documents = await reader.readDocuments(
        requests.map(({ targetId }) => targetId),
        signal,
      );
      return requests.map((request): DocumentBuildResult<Row> => {
        const result = documents.get(request.targetId);
        if (!result) throw new Error("Organization Document batch read coverage mismatch");
        if (result.status === "failed") return { ...request, status: "failed", error: result.error };
        return { ...request, status: "built", row: publicationRow(result.document, observedAt) };
      });
    },
    assignments: sql`
      rebuilt_at = p.rebuilt_at, code = p.code, name = p.name, type = p.type, level = p.level,
      status = p.status, is_virtual = p.is_virtual, is_entity = p.is_entity, path = p.path,
      custom_attributes = p.custom_attributes, path_codes = p.path_codes`,
  });
}
