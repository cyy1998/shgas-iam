import { expect, test } from "bun:test";
import {
  createOrganizationDocumentInvalidation,
  type OrganizationDocumentSourceChange,
} from "@backend/documents/core/organization/producer";
import {
  createOrganizationDocumentQueryRepository,
  createOrganizationDocumentQueryService,
} from "@backend/documents/core/organization/query";
import type { OrganizationOutboxJobPayload } from "@backend/documents/core/organization/work.types";
import type { DbTransaction } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { customAttributeDefinitions } from "@backend/platform/db/schema/public";
import { seedOrganization, seedOrgTree } from "@backend/platform/db/testing/seed";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import { OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { eq, sql } from "drizzle-orm";
import {
  createOrganizationDocumentTestRuntime,
  resetOrganizationDocuments,
  useDocumentsPostgres,
} from "../../support/documents-testkit";

const harness = useDocumentsPostgres({ reset: resetOrganizationDocuments });

test("backfill publishes an independent organization and its complete ordered path through normal work", async () => {
  await seedOrgTree(harness.db, {
    id: 1,
    orgCode: "ROOT",
    orgName: "Root",
    status: OrganizationStatus.Pause,
    children: [{ id: 2, orgCode: "CHILD", orgName: "Child", status: OrganizationStatus.Disable }],
  });
  const { processor, drain } = createProcessor();

  const backfill = await processor.backfillAllOrganizations({ batchSize: 1 });
  await drain();
  const rows = await harness.sql`SELECT * FROM organization_document ORDER BY organization_id`;
  const pending = await harness.sql`SELECT status FROM organization_document_rebuild_state ORDER BY organization_id`;

  expect(backfill).toMatchObject({ registered: 2, enqueued: 2 });
  expect(rows[1]).toMatchObject({
    source_version: "1",
    search_visible: true,
    schema_version: 2,
    path_codes: ["ROOT", "CHILD"],
    custom_attributes: null,
    code: "CHILD",
    name: "Child",
    type: OrganizationType.Department,
    status: OrganizationStatus.Disable,
    level: 2,
    is_virtual: false,
    is_entity: false,
    path: [
      { code: "ROOT", name: "Root", type: OrganizationType.Department, level: 1, distanceToTarget: 1 },
      { code: "CHILD", name: "Child", type: OrganizationType.Department, level: 2, distanceToTarget: 0 },
    ],
  });
  expect([...pending]).toEqual([{ status: "processed" }, { status: "processed" }]);
});

function createProcessor() {
  return createOrganizationDocumentTestRuntime(harness.db);
}

test("a definition change rebuilds only organizations carrying the attribute and removes disabled values", async () => {
  const { db, sql } = harness;
  await seedOrganization(db, { id: 1, orgCode: "WITH", customAttributes: { featured: false, legacy: "hidden" } });
  await seedOrganization(db, { id: 2, orgCode: "WITHOUT" });
  await db.insert(customAttributeDefinitions).values([
    { entityType: "organization", code: "featured", valueType: "boolean", displayName: "Featured" },
    { entityType: "user", code: "legacy", valueType: "text", displayName: "Legacy" },
  ]);
  const { processor, sourceJobs, drain } = createProcessor();
  await processor.backfillAllOrganizations();
  await drain();
  const query = createOrganizationDocumentQueryService({ repository: createOrganizationDocumentQueryRepository(db) });
  expect((await query.getByCode("WITH")).customAttributes).toEqual({ featured: false });
  expect((await query.getByCode("WITHOUT")).customAttributes).toBeUndefined();

  await createSourceUnitOfWork(sourceJobs).transaction(async ({ sourceDb, invalidation }) => {
    await sourceDb
      .update(customAttributeDefinitions)
      .set({ enabled: false })
      .where(eq(customAttributeDefinitions.code, "featured"));
    await invalidation.recordChanges([{ kind: "custom-attribute-definition", attributeCode: "featured" }]);
  });
  await drain();

  expect((await query.getByCode("WITH")).customAttributes).toBeUndefined();
  const rows =
    await sql`SELECT code, source_version, custom_attributes FROM organization_document ORDER BY organization_id`;
  expect([...rows]).toEqual([
    { code: "WITH", source_version: "2", custom_attributes: null },
    { code: "WITHOUT", source_version: "1", custom_attributes: null },
  ]);
});

test("source writes and change registration roll back together without delivering wakeups", async () => {
  const sourceJobs: OrganizationOutboxJobPayload[] = [];
  const uow = createSourceUnitOfWork(sourceJobs);
  const failure = await captureRejection(
    uow.transaction(async ({ sourceDb, invalidation }) => {
      await sourceDb.execute(
        "INSERT INTO organization (id, org_code, org_name, path, level, org_type) VALUES (1, 'ROLLED', 'Rolled', '/1', 1, '部门')",
      );
      await invalidation.recordChanges([{ kind: "created", organizationId: 1 }]);
      throw new Error("source transaction rejected");
    }),
  );
  const source = await harness.sql`SELECT id FROM organization`;
  const changes = await harness.sql`SELECT id FROM organization_document_outbox`;

  expect(failure).toBeInstanceOf(Error);
  expect([...source]).toEqual([]);
  expect([...changes]).toEqual([]);
  expect(sourceJobs).toEqual([]);
});

test("a large committed subtree registers every target once and replays its complete original receipt", async () => {
  const targetCount = 2_001;
  await harness.sql`INSERT INTO organization (id, org_code, org_name, parent_id, path, level, org_type)
    SELECT id, 'ORG-' || id, 'Organization ' || id, CASE WHEN id=1 THEN -1 ELSE 1 END,
      CASE WHEN id=1 THEN '/1' ELSE '/1/' || id END, CASE WHEN id=1 THEN 1 ELSE 2 END,
      ${OrganizationType.Department}
    FROM generate_series(1, ${targetCount}) AS target(id)`;
  await harness.sql`INSERT INTO organization_closure (ancestor_id, descendant_id, depth)
    SELECT id, id, 0 FROM generate_series(1, ${targetCount}) AS target(id)
    UNION ALL SELECT 1, id, 1 FROM generate_series(2, ${targetCount}) AS target(id)`;
  await harness.sql`INSERT INTO organization_document_rebuild_state (organization_id, version)
    VALUES (1,7), (1001,7), (${targetCount},7)`;
  const { processor, sourceJobs, rebuildJobs } = createProcessor();
  await recordChange([{ kind: "updated", organizationId: 1, changedFields: ["name"] }], sourceJobs, async (tx) => {
    await tx.execute(sql`UPDATE organization SET org_name='Renamed root' WHERE id=1`);
  });
  const payload = sourceJobs[0]!;

  const expanded = await processor.processOutbox(payload);
  const replayed = await processor.processOutbox(payload);
  const states = await harness.sql`SELECT organization_id, version, status
    FROM organization_document_rebuild_state ORDER BY organization_id`;
  const [receipt] = await harness.sql`SELECT status, rebuild_requests FROM organization_document_outbox
    WHERE id=${payload.outboxId}`;
  const expectedJobs = Array.from({ length: targetCount }, (_, index) => {
    const organizationId = index + 1;
    return { organizationId, version: [1, 1001, targetCount].includes(organizationId) ? "8" : "1" };
  });

  expect(expanded).toEqual({ status: "expanded", registered: targetCount });
  expect(replayed).toEqual({ status: "replayed" });
  expect([...states]).toEqual(
    expectedJobs.map(({ organizationId, version }) => ({
      organization_id: organizationId,
      version,
      status: "pending",
    })),
  );
  expect(receipt).toEqual({
    status: "processed",
    rebuild_requests: expectedJobs.map(({ organizationId, version }) => ({ targetId: organizationId, version })),
  });
  expect(rebuildJobs.slice(0, targetCount)).toEqual(expectedJobs);
  expect(rebuildJobs.slice(targetCount)).toEqual(expectedJobs);
});

test("newer deletion publication retains its version and rejects a late visible candidate", async () => {
  await seedTree();
  const { processor, sourceJobs, drain } = createProcessor();
  await processor.backfillAllOrganizations();
  await drain();
  await recordChange([{ kind: "updated", organizationId: 2, changedFields: ["status"] }], sourceJobs);
  await processor.processOutbox(sourceJobs.at(-1)!);
  const oldCandidate = await processor.prepareRebuild({ organizationId: 2, version: "2" });
  expect(oldCandidate).not.toBeNull();
  await recordChange([{ kind: "deleted", organizationId: 2 }], sourceJobs, async (sourceDb) => {
    await sourceDb.execute(sql`UPDATE organization SET is_delete = TRUE WHERE id = 2`);
  });
  await processor.processOutbox(sourceJobs.at(-1)!);
  const removed = await processor.processRebuild({ organizationId: 2, version: "3" });
  const late = await processor.publishPrepared(oldCandidate!);
  const rows = await harness.sql`SELECT * FROM organization_document WHERE organization_id = 2`;
  const dirty =
    await harness.sql`SELECT version, status FROM organization_document_rebuild_state WHERE organization_id = 2`;

  expect(removed).toEqual({ status: "published" });
  expect(late).toEqual({ status: "stale" });
  expect(rows[0]).toMatchObject({
    code: null,
    name: null,
    type: null,
    level: null,
    status: null,
    is_virtual: null,
    is_entity: null,
    path: null,
    custom_attributes: null,
    path_codes: null,
    search_visible: false,
    source_version: "3",
  });
  expect(dirty[0]).toMatchObject({ version: "3", status: "processed" });
});

test("broken source paths fail rebuilding while retaining the last legal published document", async () => {
  await seedTree();
  const { processor, sourceJobs, drain } = createProcessor();
  await processor.backfillAllOrganizations();
  await drain();
  await harness.sql`DELETE FROM organization_closure WHERE ancestor_id=1 AND descendant_id=2`;
  await recordChange([{ kind: "updated", organizationId: 2, changedFields: ["status"] }], sourceJobs);
  await processor.processOutbox(sourceJobs.at(-1)!);
  const failure = await captureRejection(processor.processRebuild({ organizationId: 2, version: "2" }));
  const row = await harness.sql`SELECT code, path, source_version FROM organization_document WHERE organization_id=2`;
  const dirty =
    await harness.sql`SELECT version, status, processing_token FROM organization_document_rebuild_state WHERE organization_id=2`;

  expect(failure).toBeInstanceOf(Error);
  expect(row[0]).toMatchObject({
    source_version: "1",
    code: "CHILD",
    path: [{ code: "ROOT" }, { code: "CHILD" }],
  });
  expect(dirty[0]).toMatchObject({ version: "2", status: "failed", processing_token: null });
});

test("normal build reads target and ancestors from one consistent source snapshot", async () => {
  await seedTree();
  const { processor, sourceJobs } = createProcessor();
  await processor.backfillAllOrganizations();
  for (const payload of sourceJobs) await processor.processOutbox(payload);
  const blocker = await harness.sql.reserve();
  let preparedPromise: ReturnType<typeof processor.prepareRebuild> | undefined;
  try {
    await blocker.unsafe("BEGIN");
    await blocker.unsafe("LOCK TABLE organization_closure IN ACCESS EXCLUSIVE MODE");
    preparedPromise = processor.prepareRebuild({ organizationId: 2, version: "1" });
    const deadline = Date.now() + 2000;
    while (true) {
      const rows = await harness.sql`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query LIKE '%organization_closure%') AS blocked`;
      if (rows[0]?.blocked === true) break;
      if (Date.now() > deadline) throw new Error("Build did not reach the controlled closure read");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await harness.sql`UPDATE organization SET org_name=CASE WHEN id=1 THEN 'Concurrent root' ELSE 'Concurrent child' END WHERE id IN (1,2)`;
    await blocker.unsafe("COMMIT");
    const prepared = await preparedPromise;
    expect(prepared?.document).toMatchObject({
      name: "Child",
      path: [{ name: "Root" }, { name: "Child" }],
    });
  } finally {
    await blocker.unsafe("ROLLBACK");
    blocker.release();
    await preparedPromise;
  }
});

test("a missing source row fails rebuilding instead of manufacturing a deletion tombstone", async () => {
  await harness.sql`INSERT INTO organization_document_rebuild_state (organization_id,version) VALUES (999,1)`;
  const { processor } = createProcessor();
  const failure = await captureRejection(processor.processRebuild({ organizationId: 999, version: "1" }));
  const publications = await harness.sql`SELECT organization_id FROM organization_document WHERE organization_id=999`;
  const state = await harness.sql`SELECT status FROM organization_document_rebuild_state WHERE organization_id=999`;
  expect(failure).toBeInstanceOf(Error);
  expect([...publications]).toEqual([]);
  expect(state[0]?.status).toBe("failed");
});

async function seedTree() {
  await seedOrgTree(harness.db, {
    id: 1,
    orgCode: "ROOT",
    orgName: "Root",
    children: [{ id: 2, orgCode: "CHILD", orgName: "Child" }],
  });
}

function createSourceUnitOfWork(sourceJobs: OrganizationOutboxJobPayload[]) {
  return createUnitOfWork({
    db: harness.db,
    logger: { warn() {} },
    createTxPorts(sourceDb, lifecycle) {
      return {
        sourceDb,
        invalidation: createOrganizationDocumentInvalidation({
          db: sourceDb,
          lifecycle,
          jobProducer: {
            async enqueueOutboxEntries(payloads) {
              sourceJobs.push(...payloads);
              return { enqueued: payloads.length };
            },
          },
        }),
      };
    },
  });
}

async function recordChange(
  changes: OrganizationDocumentSourceChange[],
  sourceJobs: OrganizationOutboxJobPayload[],
  sourceWrite?: (db: DbTransaction) => Promise<void>,
) {
  const uow = createSourceUnitOfWork(sourceJobs);
  await uow.transaction(async ({ sourceDb, invalidation }) => {
    await sourceWrite?.(sourceDb);
    await invalidation.recordChanges(changes);
  });
}

test("the shared publisher bounds an Organization row lock wait and leaves skipped locked work recoverable", async () => {
  const { processor, request, rebuildJobs } = await readyWork(200);
  const prepared = await processor.prepareRebuild(request);
  if (!prepared) throw new Error("The pending Organization rebuild could not be claimed");
  const blocker = await harness.sql.reserve();
  let publication: ReturnType<typeof observePublication> | undefined;
  try {
    await blocker.unsafe("BEGIN");
    await blocker`SELECT organization_id FROM organization_document_rebuild_state WHERE organization_id=1 FOR UPDATE`;
    const started = performance.now();
    publication = observePublication(processor.publishPrepared(prepared));
    const outcome = await within(publication, 900);
    if (!(outcome.error instanceof AggregateError)) throw new Error("Expected a publication failure");
    expect(extractPostgresError(outcome.error.errors[0])?.code).toBe("55P03");
    expect(performance.now() - started).toBeLessThan(600);
    // The external owner still holds the row. Failure cleanup must skip it
    // instead of starting another unbounded wait after lock_timeout rolls back.
    const [held] = await harness.sql`SELECT version,status,processing_token
      FROM organization_document_rebuild_state WHERE organization_id=1`;
    const documents = await harness.sql`SELECT organization_id FROM organization_document WHERE organization_id=1`;
    expect(held).toEqual({ version: "1", status: "processing", processing_token: prepared.processingToken });
    expect(documents).toHaveLength(0);
  } finally {
    await blocker.unsafe("ROLLBACK");
    blocker.release();
    await publication;
  }

  const repair = await processor.repairFailedOrStale({ staleBefore: new Date(Date.now() + 60_000), limit: 10 });
  expect(repair.rebuilds).toEqual({ selected: 1, enqueued: 1, failed: 0 });
  const retry = rebuildJobs.at(-1);
  if (!retry) throw new Error("Repair did not wake the retained Organization rebuild");
  const recovered = await processor.processRebuild(retry);
  const row = await publishedState();
  expect(recovered).toEqual({ status: "published" });
  expect(row).toEqual({
    name: "Before",
    source_version: "1",
    version: "1",
    status: "processed",
    processing_token: null,
  });
});

test("a reclaimed Organization version rejects the former token without completing the new owner's work", async () => {
  const { processor, request } = await readyWork();
  const oldCandidate = await processor.prepareRebuild(request);
  if (!oldCandidate) throw new Error("The original Organization rebuild could not be claimed");
  await processor.repairFailedOrStale({ staleBefore: new Date(Date.now() + 60_000), limit: 10 });
  const newCandidate = await processor.prepareRebuild(request);
  if (!newCandidate) throw new Error("The stale Organization rebuild was not reclaimable");
  expect(newCandidate.processingToken).not.toBe(oldCandidate.processingToken);

  const late = await processor.publishPrepared(oldCandidate);
  const [owned] = await harness.sql`SELECT version,status,processing_token
    FROM organization_document_rebuild_state WHERE organization_id=1`;
  const prematureDocuments =
    await harness.sql`SELECT organization_id FROM organization_document WHERE organization_id=1`;
  expect(late).toEqual({ status: "stale" });
  expect(owned).toEqual({ version: "1", status: "processing", processing_token: newCandidate.processingToken });
  expect(prematureDocuments).toHaveLength(0);

  const current = await processor.publishPrepared(newCandidate);
  const row = await publishedState();
  expect(current).toEqual({ status: "published" });
  expect(row).toEqual({
    name: "Before",
    source_version: "1",
    version: "1",
    status: "processed",
    processing_token: null,
  });
});

test("Organization Document and processed status roll back together when completion fails, then repair publishes both", async () => {
  const { processor, request, rebuildJobs } = await readyWork();
  await harness.sql.unsafe(`CREATE FUNCTION reject_organization_completion() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.status='processed' THEN
      RAISE EXCEPTION 'controlled Organization completion failure' USING ERRCODE='23514';
    END IF; RETURN NEW; END $$`);
  await harness.sql.unsafe(`CREATE TRIGGER reject_organization_completion BEFORE UPDATE
    ON organization_document_rebuild_state FOR EACH ROW EXECUTE FUNCTION reject_organization_completion()`);
  try {
    const failed = await observePublication(processor.processRebuild(request));
    const documents = await harness.sql`SELECT organization_id FROM organization_document WHERE organization_id=1`;
    const [state] = await harness.sql`SELECT version,status,processing_token
      FROM organization_document_rebuild_state WHERE organization_id=1`;
    expect(failed.error).toBeInstanceOf(Error);
    expect(documents).toHaveLength(0);
    expect(state).toEqual({ version: "1", status: "failed", processing_token: null });
  } finally {
    await harness.sql.unsafe("DROP TRIGGER reject_organization_completion ON organization_document_rebuild_state");
    await harness.sql.unsafe("DROP FUNCTION reject_organization_completion()");
  }

  const repair = await processor.repairFailedOrStale({ staleBefore: new Date(0), limit: 10 });
  expect(repair.rebuilds).toEqual({ selected: 1, enqueued: 1, failed: 0 });
  const retry = rebuildJobs.at(-1);
  if (!retry) throw new Error("Repair did not wake the failed Organization rebuild");
  const published = await processor.processRebuild(retry);
  const row = await publishedState();
  expect(published).toEqual({ status: "published" });
  expect(row).toEqual({
    name: "Before",
    source_version: "1",
    version: "1",
    status: "processed",
    processing_token: null,
  });
});

test("multi-target batch completion trigger failure rolls back all documents without binary fallback", async () => {
  await seedOrganization(harness.db, { id: 1, orgCode: "ROOT-1", orgName: "One" });
  await seedOrganization(harness.db, { id: 2, orgCode: "ROOT-2", orgName: "Two" });
  const { processor, sourceJobs, rebuildJobs } = createOrganizationDocumentTestRuntime(harness.db);
  await processor.backfillAllOrganizations();
  for (const payload of sourceJobs) await processor.processOutbox(payload);
  await harness.sql.unsafe(`CREATE FUNCTION reject_batch_org_completion() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.status='processed' THEN
        RAISE EXCEPTION 'controlled batch completion failure' USING ERRCODE='23514';
      END IF;
      RETURN NEW;
    END $$`);
  await harness.sql.unsafe(`CREATE TRIGGER reject_batch_org_completion BEFORE UPDATE
    ON organization_document_rebuild_state FOR EACH ROW EXECUTE FUNCTION reject_batch_org_completion()`);
  let transactions = 0;
  const countingDb = new Proxy(harness.db, {
    get(target, key, receiver) {
      if (key === "transaction")
        return (...args: Parameters<typeof target.transaction>) => {
          transactions += 1;
          return target.transaction(...args);
        };
      return Reflect.get(target, key, receiver);
    },
  });
  const counted = createOrganizationDocumentTestRuntime(countingDb);
  try {
    const outcome = await observePublication(counted.processor.processRebuildBatch(rebuildJobs, 10));
    expect(outcome.error).toBeInstanceOf(AggregateError);
    expect(transactions).toBe(2);
    const docs = await harness.sql`SELECT organization_id FROM organization_document ORDER BY organization_id`;
    const states =
      await harness.sql`SELECT organization_id, status, processing_token FROM organization_document_rebuild_state ORDER BY organization_id`;
    expect([...docs]).toEqual([]);
    expect([...states]).toEqual([
      { organization_id: 1, status: "failed", processing_token: null },
      { organization_id: 2, status: "failed", processing_token: null },
    ]);
  } finally {
    await harness.sql.unsafe("DROP TRIGGER reject_batch_org_completion ON organization_document_rebuild_state");
    await harness.sql.unsafe("DROP FUNCTION reject_batch_org_completion()");
  }
});

test("multi-target lockAndPublishMany isolates a retained newer document while publishing healthy siblings", async () => {
  await seedOrganization(harness.db, { id: 1, orgCode: "ROOT-1", orgName: "One" });
  await seedOrganization(harness.db, { id: 2, orgCode: "ROOT-2", orgName: "Two" });
  const { processor, sourceJobs, rebuildJobs } = createOrganizationDocumentTestRuntime(harness.db);
  await processor.backfillAllOrganizations();
  for (const payload of sourceJobs) await processor.processOutbox(payload);
  await harness.sql`INSERT INTO organization_document (
    organization_id, schema_version, source_version, search_visible, rebuilt_at, code, name, type, level, status, is_virtual, is_entity, path, path_codes
  ) VALUES (2, 2, 99, true, NOW(), 'ROOT-2', 'Retained', 'company', 1, 1, false, true,
    '[{"code":"ROOT-2","name":"Retained","type":"company","level":1,"distanceToTarget":0}]'::jsonb, ARRAY['ROOT-2'])`;
  const outcome = await observePublication(processor.processRebuildBatch(rebuildJobs, 10));
  expect(outcome.error).toBeInstanceOf(AggregateError);
  const docs =
    await harness.sql`SELECT organization_id, source_version, name FROM organization_document ORDER BY organization_id`;
  const states =
    await harness.sql`SELECT organization_id, status FROM organization_document_rebuild_state ORDER BY organization_id`;
  expect([...docs]).toEqual([
    { organization_id: 1, source_version: "1", name: "One" },
    { organization_id: 2, source_version: "99", name: "Retained" },
  ]);
  expect([...states]).toEqual([
    { organization_id: 1, status: "processed" },
    { organization_id: 2, status: "failed" },
  ]);
});

test("multi-target batch build isolates a broken closure while publishing healthy and tombstoned siblings", async () => {
  await seedOrgTree(harness.db, {
    id: 1,
    orgCode: "ROOT",
    orgName: "Root",
    children: [{ id: 2, orgCode: "BROKEN", orgName: "Broken" }],
  });
  await seedOrganization(harness.db, { id: 3, orgCode: "DELETED", orgName: "Deleted", isDelete: true });
  await harness.sql`DELETE FROM organization_closure WHERE ancestor_id = 1 AND descendant_id = 2`;

  const { processor, sourceJobs, rebuildJobs } = createOrganizationDocumentTestRuntime(harness.db);
  await processor.backfillAllOrganizations();
  for (const payload of sourceJobs) await processor.processOutbox(payload);
  const outcome = await observePublication(processor.processRebuildBatch(rebuildJobs, 10));
  expect(outcome.error).toBeInstanceOf(AggregateError);

  const docs =
    await harness.sql`SELECT organization_id, code, search_visible FROM organization_document ORDER BY organization_id`;
  const states =
    await harness.sql`SELECT organization_id, status FROM organization_document_rebuild_state ORDER BY organization_id`;
  expect([...docs]).toEqual([
    { organization_id: 1, code: "ROOT", search_visible: true },
    { organization_id: 3, code: null, search_visible: false },
  ]);
  expect([...states]).toEqual([
    { organization_id: 1, status: "processed" },
    { organization_id: 2, status: "failed" },
    { organization_id: 3, status: "processed" },
  ]);
});

async function readyWork(lockTimeoutMs?: number) {
  await seedOrganization(harness.db, { id: 1, orgCode: "ROOT", orgName: "Before" });
  const { processor, sourceJobs, rebuildJobs } = createOrganizationDocumentTestRuntime(harness.db, lockTimeoutMs);
  await processor.backfillAllOrganizations();
  for (const payload of sourceJobs) await processor.processOutbox(payload);
  const request = rebuildJobs.shift();
  if (!request) throw new Error("Backfill did not register an Organization rebuild");
  return { processor, request, rebuildJobs };
}

async function publishedState() {
  const [row] =
    await harness.sql`SELECT name,source_version,version,organization_document_rebuild_state.status,processing_token
    FROM organization_document JOIN organization_document_rebuild_state USING (organization_id) WHERE organization_id=1`;
  return row;
}

async function observePublication<T>(operation: Promise<T>) {
  try {
    return { value: await operation, error: undefined };
  } catch (error) {
    return { value: undefined, error };
  }
}

async function within<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Organization publication exceeded its lock-wait budget")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
