import { expect, test } from "bun:test";
import {
  createOrganizationDocumentQuery,
  ORGANIZATION_DOCUMENT_SCHEMA_VERSION,
} from "@backend/documents/core/organization";
import { organizationDocumentColumns } from "@backend/documents/core/organization/columns";
import { organizationDocuments } from "@backend/platform/db/schema/public";
import { OrganizationDocumentSchema, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { eq } from "drizzle-orm";
import { resetOrganizationDocuments, useDocumentsPostgres } from "../../support/documents-testkit";

const harness = useDocumentsPostgres({ reset: resetOrganizationDocuments });
const document = {
  code: "ROOT",
  name: "Published name",
  type: OrganizationType.Department,
  level: 1,
  status: OrganizationStatus.Pause,
  isVirtual: false,
  isEntity: true,
  path: [{ code: "ROOT", name: "Published name", type: OrganizationType.Department, level: 1, distanceToTarget: 0 }],
};
const publication = {
  ...organizationDocumentColumns(document),
  schemaVersion: ORGANIZATION_DOCUMENT_SCHEMA_VERSION,
  sourceVersion: "1",
  requestedVersion: "1",
  rebuiltAt: new Date(),
};

test("exact detail and complete search return the same paused publication", async () => {
  await harness.db.insert(organizationDocuments).values({ ...publication, organizationId: 1 });
  const query = createOrganizationDocumentQuery(harness.db);
  const detail = await query.getByCode(document.code);
  const search = await query.search({ select: Object.keys(OrganizationDocumentSchema.shape) });

  expect(detail).toEqual(document);
  expect(search.items).toEqual([document]);
});

test("exact detail returns 404 for missing, tombstoned and stale publications", async () => {
  const query = createOrganizationDocumentQuery(harness.db);
  const missing = await query.getByCode(document.code).catch((error: unknown) => error);
  await harness.db.insert(organizationDocuments).values({
    ...publication,
    ...organizationDocumentColumns(null),
    organizationId: 1,
  });
  const tombstone = await query.getByCode(document.code).catch((error: unknown) => error);
  await harness.db.insert(organizationDocuments).values({ ...publication, organizationId: 2, schemaVersion: 1 });
  const stale = await query.getByCode(document.code).catch((error: unknown) => error);

  for (const error of [missing, tombstone, stale]) {
    expect(error).toMatchObject({
      code: DirectoryErrorCode.OrganizationNotFound,
      httpStatus: 404,
      message: "当前已发布目录中没有该组织",
    });
  }
});

test("exact detail returns a sanitized integrity error for an ambiguous published code", async () => {
  await harness.db.insert(organizationDocuments).values([
    { ...publication, organizationId: 2 },
    { ...publication, organizationId: 1 },
  ]);
  const query = createOrganizationDocumentQuery(harness.db);
  const error = await query.getByCode(document.code).catch((error: unknown) => error);

  expect(error).toMatchObject({
    code: DirectoryErrorCode.OrganizationDocumentUnavailable,
    httpStatus: 503,
    diagnostic: { failureStage: "integrity", failurePath: "code" },
  });
});

test("exact detail rejects inconsistent published path codes", async () => {
  await harness.db.insert(organizationDocuments).values({ ...publication, organizationId: 1 });
  await harness.db
    .update(organizationDocuments)
    .set({ pathCodes: ["DRIFT"] })
    .where(eq(organizationDocuments.organizationId, 1));
  const query = createOrganizationDocumentQuery(harness.db);
  const error = await query.getByCode(document.code).catch((error: unknown) => error);

  expect(error).toMatchObject({
    code: DirectoryErrorCode.OrganizationDocumentUnavailable,
    httpStatus: 503,
    diagnostic: { failureStage: "integrity", failurePath: "document", documentId: 1 },
  });
});
