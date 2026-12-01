import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { OrganizationStatus, OrganizationType } from "@iam/contracts";
import { createDrizzlePostgresTestHarness, type DrizzlePostgresTestHarness } from "@iam/db/testing";
import {
  createOrganizationDocumentQueryRepository,
  createOrganizationDocumentQueryService,
} from "../../../src/organization/query";
import {
  createOrganizationDocumentProcessor,
  createOrganizationDocumentVerifier,
  type OrganizationOutboxJobPayload,
  type OrganizationRebuildJobPayload,
} from "../../../src/organization/worker";

let harness: DrizzlePostgresTestHarness;
beforeAll(async () => {
  harness = await createDrizzlePostgresTestHarness({ client: { max: 6, onnotice() {} } });
});
beforeEach(async () => {
  await harness.reset();
  await harness.sql`INSERT INTO organization (id, org_code, org_name, parent_id, path, level, org_type, status, is_delete)
    VALUES (1, 'ROOT', 'Root', -1, '/1', 1, ${OrganizationType.Department}, ${OrganizationStatus.Pause}, false),
      (2, 'CHILD', 'Child', 1, '/1/2', 2, ${OrganizationType.Department}, ${OrganizationStatus.Disable}, true)`;
  await harness.sql`INSERT INTO organization_closure (ancestor_id, descendant_id, depth) VALUES (1,1,0), (1,2,1), (2,2,0)`;
});
afterAll(async () => {
  await harness?.close();
});

test("full verification rejects every missing publication and deletion tombstone before first build", async () => {
  const report = await createOrganizationDocumentVerifier({ db: harness.db }).verify();

  expect(report.status).toBe("failed");
  expect(report.counts).toMatchObject({ organizations: 2, deletedOrganizations: 1, documents: 0, rebuildStates: 0 });
  expect(report.failures).toEqual([
    { code: "missing-document", count: 2, organizationIds: [1, 2], outboxIds: [] },
    { code: "missing-rebuild-state", count: 2, organizationIds: [1, 2], outboxIds: [] },
  ]);
});

test("normal first build passes a complete independent inventory including processed deletion tombstones", async () => {
  await publishAll();
  const report = await createOrganizationDocumentVerifier({ db: harness.db }).verify();

  expect(report).toMatchObject({
    schemaVersion: 2,
    status: "passed",
    counts: {
      organizations: 2,
      deletedOrganizations: 1,
      documents: 2,
      visibleDocuments: 1,
      tombstones: 1,
      rebuildStates: 2,
      outbox: 2,
    },
    failures: [],
  });
});

test("valid publications still require a validated, enforced v2 CHECK", async () => {
  await publishAll();
  const verifier = createOrganizationDocumentVerifier({ db: harness.db });
  const [check] = await harness.sql<{ definition: string }[]>`
    SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
    WHERE conrelid = 'organization_document'::regclass AND conname = 'organization_document_v2_visibility_check'`;
  if (!check) throw new Error("Expected the v2 visibility CHECK");
  const missingCheck = {
    code: "document-constraint-missing",
    count: 1,
    organizationIds: [],
    outboxIds: [],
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

test("backfill publishes past both missing and lagging Rebuild State versions", async () => {
  await harness.sql`INSERT INTO organization_document (organization_id, schema_version, source_version, search_visible)
    VALUES (1, 1, 7, false), (2, 1, 11, false)`;
  await harness.sql`INSERT INTO organization_document_rebuild_state (organization_id, version) VALUES (2, 3)`;
  await publishAll();
  const rows = await harness.sql`SELECT organization_id, schema_version, source_version, search_visible
    FROM organization_document ORDER BY organization_id`;
  expect([...rows]).toEqual([
    { organization_id: 1, schema_version: 2, source_version: "8", search_visible: true },
    { organization_id: 2, schema_version: 2, source_version: "12", search_visible: false },
  ]);
  const report = await createOrganizationDocumentVerifier({ db: harness.db }).verify();
  expect(report.status).toBe("passed");
});

async function publishAll() {
  const sourceJobs: OrganizationOutboxJobPayload[] = [];
  const rebuildJobs: OrganizationRebuildJobPayload[] = [];
  const processor = createOrganizationDocumentProcessor({
    db: harness.db,
    jobProducer: {
      async enqueueOutboxEntries(payloads) {
        sourceJobs.push(...payloads);
        return { enqueued: payloads.length };
      },
      async enqueueRebuilds(payloads) {
        rebuildJobs.push(...payloads);
        return { enqueued: payloads.length };
      },
    },
  });
  await processor.backfillAllOrganizations({ batchSize: 1 });
  for (const payload of sourceJobs) await processor.processOutbox(payload);
  for (const payload of rebuildJobs) await processor.processRebuild(payload);
  return processor;
}

test("verification rejects old schema rows including tombstones while online search only filters those rows", async () => {
  await publishAll();
  await harness.sql`UPDATE organization_document SET schema_version = 1`;
  const report = await createOrganizationDocumentVerifier({ db: harness.db }).verify();
  const search = createOrganizationDocumentQueryService({
    repository: createOrganizationDocumentQueryRepository(harness.db),
  });
  const visible = await search.search({ filter: { field: "code", op: "eq", value: "ROOT" } });

  expect(report.failures).toContainEqual({ code: "schema-mismatch", count: 2, organizationIds: [1, 2], outboxIds: [] });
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
    await publishAll();
    await harness.sql.unsafe(`UPDATE organization_document SET ${mutation} WHERE organization_id = 1`);
    const before = await harness.sql`SELECT * FROM organization_document ORDER BY organization_id`;
    const report = await createOrganizationDocumentVerifier({ db: harness.db }).verify();
    const after = await harness.sql`SELECT * FROM organization_document ORDER BY organization_id`;

    expect(report.status).toBe("failed");
    if (invalid) {
      expect(report.failures).toContainEqual({
        code: "invalid-document",
        count: 1,
        organizationIds: [1],
        outboxIds: [],
      });
    }
    expect(report.failures).toContainEqual({ code: "source-mismatch", count: 1, organizationIds: [1], outboxIds: [] });
    expect(Array.from(after)).toEqual(Array.from(before));
  });
}

test("verification compares full source facts and deletion state rather than trusting structurally valid documents", async () => {
  await publishAll();
  await harness.sql`UPDATE organization SET org_name = 'New root', is_virtual = true WHERE id = 1`;
  await harness.sql`UPDATE organization SET is_delete = false WHERE id = 2`;
  const report = await createOrganizationDocumentVerifier({ db: harness.db }).verify();

  expect(report.status).toBe("failed");
  expect(report.failures).toContainEqual({ code: "source-mismatch", count: 2, organizationIds: [1, 2], outboxIds: [] });
});

test("verification reports all invalid source paths without aborting the remaining organization scan", async () => {
  await publishAll();
  await harness.sql`UPDATE organization SET is_delete = false WHERE id = 2`;
  await harness.sql`UPDATE organization SET path = '/999' WHERE id = 1`;
  const report = await createOrganizationDocumentVerifier({ db: harness.db }).verify();

  expect(report.status).toBe("failed");
  expect(report.failures).toContainEqual({
    code: "invalid-source-path",
    count: 2,
    organizationIds: [1, 2],
    outboxIds: [],
  });
});

for (const status of ["pending", "processing", "failed"] as const) {
  test(`full verification rejects ${status} work in both durable stages`, async () => {
    await publishAll();
    const token = status === "processing" ? randomUUID() : null;
    const startedAt = status === "processing" ? new Date().toISOString() : null;
    await harness.sql`UPDATE organization_document_outbox SET status = ${status}, processing_token = ${token}, processing_started_at = ${startedAt}, processed_at = NULL`;
    await harness.sql`UPDATE organization_document_rebuild_state SET status = ${status}, processing_token = ${token}, processing_started_at = ${startedAt}, processed_at = NULL`;
    const changes = await harness.sql<{ id: string }[]>`SELECT id FROM organization_document_outbox ORDER BY id`;
    const report = await createOrganizationDocumentVerifier({ db: harness.db }).verify();

    expect(report.status).toBe("failed");
    expect(report.failures).toContainEqual({
      code: "unprocessed-rebuild-state",
      count: 2,
      organizationIds: [1, 2],
      outboxIds: [],
    });
    expect(report.failures).toContainEqual({
      code: "unprocessed-outbox",
      count: 2,
      organizationIds: [1, 2],
      outboxIds: changes.map((row) => row.id),
    });
  });
}

test("verification rejects publication versions that differ from processed work for live rows and tombstones", async () => {
  await publishAll();
  await harness.sql`UPDATE organization_document SET source_version = 9`;
  const report = await createOrganizationDocumentVerifier({ db: harness.db }).verify();

  expect(report.status).toBe("failed");
  expect(report.failures).toContainEqual({
    code: "version-mismatch",
    count: 2,
    organizationIds: [1, 2],
    outboxIds: [],
  });
});

test("processed status cannot replace completion receipts for either durable stage", async () => {
  await publishAll();
  await harness.sql`UPDATE organization_document_outbox SET processed_at = NULL`;
  await harness.sql`UPDATE organization_document_rebuild_state SET processed_at = NULL`;
  const changes = await harness.sql<{ id: string }[]>`SELECT id FROM organization_document_outbox ORDER BY id`;
  const report = await createOrganizationDocumentVerifier({ db: harness.db }).verify();

  expect(report.status).toBe("failed");
  expect(report.failures).toContainEqual({
    code: "invalid-rebuild-receipt",
    count: 2,
    organizationIds: [1, 2],
    outboxIds: [],
  });
  expect(report.failures).toContainEqual({
    code: "invalid-outbox-receipt",
    count: 2,
    organizationIds: [1, 2],
    outboxIds: changes.map((row) => row.id),
  });
});

test("verification rejects completed source events whose recorded rebuild versions were never fulfilled", async () => {
  await publishAll();
  await harness.sql`UPDATE organization_document_outbox SET rebuild_requests = jsonb_build_array(jsonb_build_object('targetId', organization_id, 'version', '9'))`;
  const changes = await harness.sql<{ id: string }[]>`SELECT id FROM organization_document_outbox ORDER BY id`;
  const report = await createOrganizationDocumentVerifier({ db: harness.db }).verify();

  expect(report.status).toBe("failed");
  expect(report.failures).toContainEqual({
    code: "unfulfilled-outbox",
    count: 2,
    organizationIds: [1, 2],
    outboxIds: changes.map((row) => row.id),
  });
});

for (const corruption of ["empty", "invalid-version"] as const) {
  test(`verification diagnoses ${corruption} expansion receipts instead of trusting processed status`, async () => {
    await publishAll();
    if (corruption === "empty")
      await harness.sql`UPDATE organization_document_outbox SET rebuild_requests = '[]'::jsonb`;
    else
      await harness.sql`UPDATE organization_document_outbox SET rebuild_requests = jsonb_build_array(jsonb_build_object('targetId', organization_id, 'version', 'invalid'))`;
    const report = await createOrganizationDocumentVerifier({ db: harness.db }).verify();
    const changes = await harness.sql<{ id: string }[]>`SELECT id FROM organization_document_outbox ORDER BY id`;

    expect(report.status).toBe("failed");
    expect(report.failures).toContainEqual({
      code: "invalid-outbox-receipt",
      count: 2,
      organizationIds: [1, 2],
      outboxIds: changes.map((row) => row.id),
    });
  });
}

test("full verification rejects orphan publications and durable work outside the source inventory", async () => {
  await publishAll();
  const outboxId = randomUUID();
  await harness.sql`INSERT INTO organization_document (organization_id, schema_version, source_version, search_visible) VALUES (999, 2, 1, false)`;
  await harness.sql`INSERT INTO organization_document_rebuild_state (organization_id, version, status, processed_at) VALUES (999, 1, 'processed', now())`;
  await harness.sql`INSERT INTO organization_document_outbox (id, organization_id, scope, status, processed_at, rebuild_requests)
    VALUES (${outboxId}, 999, 'self', 'processed', now(), '[{"targetId":999,"version":"1"}]'::jsonb)`;
  const report = await createOrganizationDocumentVerifier({ db: harness.db }).verify();

  expect(report.status).toBe("failed");
  expect(report.failures).toContainEqual({ code: "orphan-document", count: 1, organizationIds: [999], outboxIds: [] });
  expect(report.failures).toContainEqual({
    code: "orphan-rebuild-state",
    count: 1,
    organizationIds: [999],
    outboxIds: [],
  });
  expect(report.failures).toContainEqual({
    code: "orphan-outbox",
    count: 1,
    organizationIds: [999],
    outboxIds: [outboxId],
  });
});

test("source reader, publications, deletion counts and both work stages share one repeatable-read snapshot", async () => {
  await publishAll();
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const writer = harness.sql.begin(async (tx) => {
    await tx`LOCK TABLE organization_document IN ACCESS EXCLUSIVE MODE`;
    locked.resolve();
    await release.promise;
    await tx`UPDATE organization SET is_delete = true WHERE id = 1`;
    await tx`UPDATE organization_document SET code = NULL, name = NULL, type = NULL, level = NULL, status = NULL, is_virtual = NULL, is_entity = NULL, path = NULL, custom_attributes = NULL, path_codes = NULL, search_visible = false, source_version = 2 WHERE organization_id = 1`;
    await tx`UPDATE organization_document_rebuild_state SET version = 2 WHERE organization_id = 1`;
    await tx`UPDATE organization_document_outbox SET rebuild_requests = '[{"targetId":1,"version":"2"}]'::jsonb WHERE organization_id = 1`;
  });
  await locked.promise;
  const verifying = createOrganizationDocumentVerifier({ db: harness.db }).verify();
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
  const after = await createOrganizationDocumentVerifier({ db: harness.db }).verify();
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
