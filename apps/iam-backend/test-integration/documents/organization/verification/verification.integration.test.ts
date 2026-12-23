import { expect, test } from "bun:test";
import { createOrganizationDocumentQuery } from "@backend/documents/core/organization/query";
import {
  createOrganizationDocumentProcessor,
  createOrganizationDocumentVerifier,
} from "@backend/documents/core/organization/worker";
import { registerRebuilds } from "@backend/documents/core/update";
import { seedOrgTree } from "@backend/platform/db/testing/seed";
import { OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { snapshotOrganizationDocuments, useDocumentsPostgres } from "../../support/documents-testkit";

let restore: () => Promise<void>;
const harness = useDocumentsPostgres({
  async prepare(harness) {
    await seedOrgTree(harness.db, {
      id: 1,
      orgCode: "ROOT",
      orgName: "Root",
      orgType: OrganizationType.Department,
      status: OrganizationStatus.Pause,
      children: [{ id: 2, orgCode: "CHILD", orgName: "Child", status: OrganizationStatus.Disable, isDelete: true }],
    });
    await publishAll();
    restore = await snapshotOrganizationDocuments(harness);
  },
  reset: () => restore(),
});

test("full verification rejects every missing publication and deletion tombstone before first build", async () => {
  await harness.sql`DELETE FROM organization_document`;
  const report = await verify();

  expect(report.status).toBe("failed");
  expect(report.counts).toMatchObject({ organizations: 2, deletedOrganizations: 1, documents: 0 });
  expect(report.failures).toEqual([{ code: "missing-document", count: 2, organizationIds: [1, 2] }]);
});

test("normal first build passes a complete independent inventory including deletion tombstones", async () => {
  const report = await verify();

  expect(report).toMatchObject({
    schemaVersion: 2,
    status: "passed",
    counts: {
      organizations: 2,
      deletedOrganizations: 1,
      documents: 2,
      visibleDocuments: 1,
      tombstones: 1,
    },
    failures: [],
  });
});

test("valid publications still require a validated, enforced v2 CHECK", async () => {
  const verifier = createOrganizationDocumentVerifier({ db: harness.db });
  const [check] = await harness.sql<{ definition: string }[]>`
    SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
    WHERE conrelid = 'organization_document'::regclass AND conname = 'organization_document_v2_visibility_check'`;
  if (!check) throw new Error("Expected the v2 visibility CHECK");
  const missingCheck = {
    code: "document-constraint-missing",
    count: 1,
    organizationIds: [],

    constraints: ["organization_document_v2_visibility_check"],
  };
  await harness.sql`ALTER TABLE organization_document DROP CONSTRAINT organization_document_v2_visibility_check`;
  try {
    const missing = await verifier.verify();
    expect(missing).toMatchObject({ status: "failed", failures: [missingCheck] });
    await harness.sql.unsafe(`ALTER TABLE organization_document
      ADD CONSTRAINT organization_document_v2_visibility_check ${check.definition} NOT VALID`);
    const unvalidated = await verifier.verify();
    expect(unvalidated).toMatchObject({ status: "failed", failures: [missingCheck] });
    await harness.sql`ALTER TABLE organization_document DROP CONSTRAINT organization_document_v2_visibility_check`;
    await harness.sql.unsafe(`ALTER TABLE organization_document
      ADD CONSTRAINT organization_document_v2_visibility_check ${check.definition} NOT ENFORCED`);
    const unenforced = await verifier.verify();
    expect(unenforced).toMatchObject({ status: "failed", failures: [missingCheck] });
  } finally {
    await harness.sql`ALTER TABLE organization_document DROP CONSTRAINT IF EXISTS organization_document_v2_visibility_check`;
    await harness.sql.unsafe(`ALTER TABLE organization_document
      ADD CONSTRAINT organization_document_v2_visibility_check ${check.definition}`);
  }
});

test("rebuilding upgrades legacy publications and tombstones past their existing versions", async () => {
  await harness.sql`UPDATE organization_document SET schema_version=1, source_version=7, requested_version=7`;
  await publishAll();
  const rows = await harness.sql`SELECT organization_id, schema_version, source_version, search_visible
    FROM organization_document ORDER BY organization_id`;
  expect([...rows]).toEqual([
    { organization_id: 1, schema_version: 2, source_version: "8", search_visible: true },
    { organization_id: 2, schema_version: 2, source_version: "8", search_visible: false },
  ]);
  expect((await verify()).status).toBe("passed");
});

async function publishAll() {
  const clock = { nowDate: () => new Date() };
  const requests = await harness.db.transaction((tx) => registerRebuilds(tx, "organization", [1, 2], clock.nowDate()));
  const processor = createOrganizationDocumentProcessor({ db: harness.db, clock });
  const result = await processor.rebuild(requests, async () => {});
  expect(result.published).toEqual([1, 2]);
}

function verify() {
  return createOrganizationDocumentVerifier({ db: harness.db }).verify();
}

test("verification rejects old schema rows including tombstones while online search only filters those rows", async () => {
  await harness.sql`UPDATE organization_document SET schema_version = 1`;
  const report = await verify();
  const search = createOrganizationDocumentQuery(harness.db);
  const visible = await search.search({ filter: { field: "code", op: "eq", value: "ROOT" } });

  expect(report.failures).toContainEqual({ code: "schema-mismatch", count: 2, organizationIds: [1, 2] });
  expect(report.status).toBe("failed");
  expect(visible.items).toEqual([]);
});

for (const [column, mutation, invalid] of [
  ["code", "code = 'DRIFT'", true],
  ["name", "name = 'Drift'", true],
  ["type", "type = '分公司'", true],
  ["level", "level = 2", true],
  ["status", "status = 3", false],
  ["is_virtual", "is_virtual = NOT is_virtual", false],
  ["is_entity", "is_entity = NOT is_entity", false],
  ["path", `path = jsonb_set(path, '{0,internalId}', '1')`, true],
  ["path distance", `path = jsonb_set(path, '{0,distanceToTarget}', '1')`, true],
  ["custom_attributes", `custom_attributes = '{"flag":false,"count":0,"values":[]}'`, false],
  ["path_codes", "path_codes = ARRAY['DRIFT']", true],
  [
    "search_visible",
    "search_visible = false, code = NULL, name = NULL, type = NULL, level = NULL, status = NULL, is_virtual = NULL, is_entity = NULL, path = NULL, custom_attributes = NULL, path_codes = NULL",
    false,
  ],
] as const) {
  test(`verification detects drift in ${column} without changing stored rows`, async () => {
    await harness.sql.unsafe(`UPDATE organization_document SET ${mutation} WHERE organization_id = 1`);
    const before = await harness.sql`SELECT * FROM organization_document ORDER BY organization_id`;
    const report = await verify();
    const after = await harness.sql`SELECT * FROM organization_document ORDER BY organization_id`;

    expect(report.status).toBe("failed");
    if (invalid) {
      expect(report.failures).toContainEqual({
        code: "invalid-document",
        count: 1,
        organizationIds: [1],
      });
    }
    expect(report.failures).toContainEqual({ code: "source-mismatch", count: 1, organizationIds: [1] });
    expect(Array.from(after)).toEqual(Array.from(before));
  });
}

test("verification compares full source facts and deletion state rather than trusting structurally valid documents", async () => {
  await harness.sql`UPDATE organization SET org_name = 'New root', is_virtual = true WHERE id = 1`;
  await harness.sql`UPDATE organization SET is_delete = false WHERE id = 2`;
  const report = await verify();

  expect(report.status).toBe("failed");
  expect(report.failures).toContainEqual({ code: "source-mismatch", count: 2, organizationIds: [1, 2] });
});

test("verification reports all invalid source paths without aborting the remaining organization scan", async () => {
  await harness.sql`UPDATE organization SET is_delete = false WHERE id = 2`;
  await harness.sql`UPDATE organization SET path = '/999' WHERE id = 1`;
  const report = await verify();

  expect(report.status).toBe("failed");
  expect(report.failures).toContainEqual({
    code: "invalid-source-path",
    count: 2,
    organizationIds: [1, 2],
  });
});

test("unpublished requests block verification for live documents and deletion tombstones", async () => {
  await harness.db.transaction((tx) => registerRebuilds(tx, "organization", [1, 2], new Date()));
  const report = await verify();
  expect(report.status).toBe("failed");
  expect(report.failures).toContainEqual({ code: "unpublished-version", count: 2, organizationIds: [1, 2] });
});

test("a placeholder for a deleted organization cannot stand in for its tombstone", async () => {
  await harness.sql`DELETE FROM organization_document WHERE organization_id = 2`;
  await harness.db.transaction((tx) => registerRebuilds(tx, "organization", [2], new Date()));
  const report = await verify();
  expect(report.status).toBe("failed");
  expect(report.counts.tombstones).toBe(0);
  expect(report.failures).toContainEqual({ code: "unpublished-version", count: 1, organizationIds: [2] });
});

test("verification rejects orphan publications outside the source inventory", async () => {
  await harness.sql`INSERT INTO organization_document (organization_id, schema_version, source_version, requested_version, rebuilt_at, search_visible)
    VALUES (999, 2, 1, 1, now(), false)`;
  const report = await verify();
  expect(report.status).toBe("failed");
  expect(report.failures).toContainEqual({ code: "orphan-document", count: 1, organizationIds: [999] });
});

test("source reader, publications and deletion counts share one repeatable-read snapshot", async () => {
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const writer = harness.sql.begin(async (tx) => {
    await tx`LOCK TABLE organization_document IN ACCESS EXCLUSIVE MODE`;
    locked.resolve();
    await release.promise;
    await tx`UPDATE organization SET is_delete = true WHERE id = 1`;
    await tx`UPDATE organization_document SET code = NULL, name = NULL, type = NULL, level = NULL, status = NULL, is_virtual = NULL, is_entity = NULL, path = NULL, custom_attributes = NULL, path_codes = NULL, search_visible = false, requested_version = 2, source_version = 2 WHERE organization_id = 1`;
  });
  await locked.promise;
  const verifying = verify();
  try {
    const deadline = Date.now() + 5000;
    let waiting = false;
    while (Date.now() < deadline) {
      const locks =
        await harness.sql`SELECT pid FROM pg_locks WHERE relation = 'organization_document'::regclass AND NOT granted`;
      if (locks.length) {
        waiting = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(waiting).toBe(true);
  } finally {
    release.resolve();
    await writer;
  }
  const during = await verifying;
  const after = await verify();
  expect(during).toMatchObject({
    status: "passed",
    counts: { deletedOrganizations: 1, visibleDocuments: 1, tombstones: 1 },
    failures: [],
  });
  expect(after).toMatchObject({
    status: "passed",
    counts: { deletedOrganizations: 2, visibleDocuments: 0, tombstones: 2 },
    failures: [],
  });
}, 10_000);
