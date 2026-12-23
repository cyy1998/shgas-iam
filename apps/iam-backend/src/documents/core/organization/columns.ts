import { organizationDocuments } from "@backend/platform/db/schema/public";
import { getColumns, sql } from "drizzle-orm";
import { z } from "zod";
import { DocumentVersionSchema } from "../version";
import {
  ORGANIZATION_DOCUMENT_SCHEMA_VERSION,
  type OrganizationDocument,
  parseStoredOrganizationDocument,
} from "./schema";

const {
  requestedVersion: _requestedVersion,
  dirtyAt: _dirtyAt,
  ...publicationColumns
} = getColumns(organizationDocuments);

export const organizationDocumentRowSelection = {
  ...publicationColumns,
  attributesPresent: sql<boolean>`CASE WHEN ${organizationDocuments.organizationId} IS NULL THEN NULL ELSE ${organizationDocuments.customAttributes} IS NOT NULL END`,
  pathJsonNullAbsent: sql<boolean>`CASE WHEN ${organizationDocuments.organizationId} IS NULL THEN NULL ELSE ${organizationDocuments.path} IS DISTINCT FROM 'null'::jsonb END`,
};

export type OrganizationDocumentRow = Omit<
  typeof organizationDocuments.$inferSelect,
  "requestedVersion" | "dirtyAt"
> & {
  readonly attributesPresent: boolean;
  readonly pathJsonNullAbsent: boolean;
};

export function organizationDocumentColumns(document: OrganizationDocument | null) {
  return {
    searchVisible: document !== null,
    code: document?.code ?? null,
    name: document?.name ?? null,
    type: document?.type ?? null,
    level: document?.level ?? null,
    status: document?.status ?? null,
    isVirtual: document?.isVirtual ?? null,
    isEntity: document?.isEntity ?? null,
    path: document?.path ?? null,
    customAttributes: document?.customAttributes ?? null,
    pathCodes: document?.path.map(({ code }) => code) ?? null,
  };
}

export function organizationDocumentRowColumns({
  organizationId: _id,
  schemaVersion: _schemaVersion,
  sourceVersion: _sourceVersion,
  rebuiltAt: _rebuiltAt,
  attributesPresent: _attributesPresent,
  pathJsonNullAbsent: _pathJsonNullAbsent,
  ...columns
}: OrganizationDocumentRow) {
  return columns;
}

const publicationMetadataSchema = z.object({
  organizationId: z.number().int().positive(),
  schemaVersion: z.literal(ORGANIZATION_DOCUMENT_SCHEMA_VERSION),
  sourceVersion: DocumentVersionSchema,
  rebuiltAt: z.date(),
  searchVisible: z.boolean(),
  attributesPresent: z.boolean(),
  pathJsonNullAbsent: z.literal(true),
});

export function parseOrganizationDocumentRow(row: OrganizationDocumentRow): OrganizationDocument | null {
  publicationMetadataSchema.parse(row);
  const { searchVisible, pathCodes, customAttributes, ...fields } = organizationDocumentRowColumns(row);
  if (row.attributesPresent !== (customAttributes !== null))
    throw new Error("Organization Document custom attributes contain JSON null");
  if (!searchVisible) {
    if (Object.values({ ...fields, pathCodes, customAttributes }).some((value) => value !== null))
      throw new Error("Organization Document tombstone retains a payload");
    return null;
  }

  const document = parseStoredOrganizationDocument({
    ...fields,
    ...(customAttributes === null ? {} : { customAttributes }),
  });
  if (
    !Array.isArray(pathCodes) ||
    pathCodes.length !== document.path.length ||
    document.path.some(({ code }, index) => code !== pathCodes[index])
  )
    throw new Error("Organization Document path codes are inconsistent");
  return document;
}
