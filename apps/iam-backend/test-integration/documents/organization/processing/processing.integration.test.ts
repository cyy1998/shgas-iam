import { expect, test } from "bun:test";
import { createOrganizationDocumentQuery } from "@backend/documents/core/organization/query";
import {
  createOrganizationDocumentProcessor,
  expandOrganizationDocumentSource,
} from "@backend/documents/core/organization/worker";
import { registerRebuilds } from "@backend/documents/core/update";
import { customAttributeDefinitions, organizationDocuments } from "@backend/platform/db/schema/public";
import { seedOrganization, seedOrgTree } from "@backend/platform/db/testing/seed";
import { OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { eq } from "drizzle-orm";
import { resetOrganizationDocuments, useDocumentsPostgres } from "../../support/documents-testkit";

const harness = useDocumentsPostgres({ reset: resetOrganizationDocuments });
const clock = { nowDate: () => new Date("2026-10-26T10:00:00Z") };

function register(ids: readonly number[]) {
  return harness.db.transaction((tx) => registerRebuilds(tx, "organization", ids, clock.nowDate()));
}

function processor() {
  return createOrganizationDocumentProcessor({ db: harness.db, clock });
}

async function publish(ids: number[]) {
  const result = await processor().rebuild(await register(ids), async () => {});
  expect(result).toEqual({ published: ids, stale: [], failed: [] });
}

test("organization publications retain the complete ordered path", async () => {
  await seedTree();
  await publish([1, 2]);
  const rows = await harness.sql`SELECT * FROM organization_document ORDER BY organization_id`;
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
});

test("a definition change rebuilds only organizations carrying the attribute and removes disabled values", async () => {
  const { db, sql } = harness;
  await seedOrganization(db, { id: 1, orgCode: "WITH", customAttributes: { featured: false, legacy: "hidden" } });
  await seedOrganization(db, { id: 2, orgCode: "WITHOUT" });
  await db.insert(customAttributeDefinitions).values([
    { entityType: "organization", code: "featured", valueType: "boolean", displayName: "Featured" },
    { entityType: "user", code: "legacy", valueType: "text", displayName: "Legacy" },
  ]);
  await publish([1, 2]);
  const query = createOrganizationDocumentQuery(db);
  expect((await query.getByCode("WITH")).customAttributes).toEqual({ featured: false });
  expect((await query.getByCode("WITHOUT")).customAttributes).toBeUndefined();

  await db
    .update(customAttributeDefinitions)
    .set({ enabled: false })
    .where(eq(customAttributeDefinitions.code, "featured"));
  const requests = await db.transaction(async (tx) => {
    const ids = await expandOrganizationDocumentSource(tx, { attributeCode: "featured" });
    return registerRebuilds(tx, "organization", ids, clock.nowDate());
  });
  expect(requests).toEqual([{ targetId: 1, version: "2" }]);
  expect((await processor().rebuild(requests, async () => {})).published).toEqual([1]);
  expect((await query.getByCode("WITH")).customAttributes).toBeUndefined();
  const rows =
    await sql`SELECT code, source_version, custom_attributes FROM organization_document ORDER BY organization_id`;
  expect([...rows]).toEqual([
    { code: "WITH", source_version: "2", custom_attributes: null },
    { code: "WITHOUT", source_version: "1", custom_attributes: null },
  ]);
});

test("a large subtree registers every descendant exactly once", async () => {
  const targetCount = 2_001;
  await harness.sql`INSERT INTO organization (id, org_code, org_name, parent_id, path, level, org_type)
    SELECT id, 'ORG-' || id, 'Organization ' || id, CASE WHEN id=1 THEN -1 ELSE 1 END,
      CASE WHEN id=1 THEN '/1' ELSE '/1/' || id END, CASE WHEN id=1 THEN 1 ELSE 2 END,
      ${OrganizationType.Department}
    FROM generate_series(1, ${targetCount}) AS target(id)`;
  await harness.sql`INSERT INTO organization_closure (ancestor_id, descendant_id, depth)
    SELECT id, id, 0 FROM generate_series(1, ${targetCount}) AS target(id)
    UNION ALL SELECT 1, id, 1 FROM generate_series(2, ${targetCount}) AS target(id)`;

  await register([1, 1001, targetCount]);
  const requests = await harness.db.transaction(async (tx) => {
    const ids = await expandOrganizationDocumentSource(tx, { organizationId: 1, scope: "subtree" });
    return registerRebuilds(tx, "organization", ids, clock.nowDate());
  });
  expect(requests).toEqual(
    Array.from({ length: targetCount }, (_, i) => ({
      targetId: i + 1,
      version: [1, 1001, targetCount].includes(i + 1) ? "2" : "1",
    })),
  );
});

test("a later deletion cannot be replaced by an older request", async () => {
  await seedTree();
  await publish([2]);
  const old = await register([2]);
  await harness.sql`UPDATE organization SET is_delete=true WHERE id=2`;
  await publish([2]);
  expect(await processor().rebuild(old, async () => {})).toEqual({ published: [], stale: [2], failed: [] });
  const rows = await harness.sql`SELECT * FROM organization_document WHERE organization_id=2`;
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
    requested_version: "3",
    dirty_at: null,
  });
});

test("a broken path retains the last legal publication while healthy and deleted siblings advance", async () => {
  await seedTree();
  await seedOrganization(harness.db, { id: 3, orgCode: "DELETED", isDelete: true });
  await publish([2]);
  await harness.sql`DELETE FROM organization_closure WHERE ancestor_id=1 AND descendant_id=2`;
  const requests = await register([1, 2, 3]);
  const result = await processor().rebuild(requests, async () => {});
  expect(result.published).toEqual([1, 3]);
  expect(result.failed.map((r) => r.targetId)).toEqual([2]);
  expect(
    await harness.db.select().from(organizationDocuments).orderBy(organizationDocuments.organizationId),
  ).toMatchObject([
    { organizationId: 1, code: "ROOT", sourceVersion: "1", dirtyAt: null },
    {
      organizationId: 2,
      code: "CHILD",
      path: [{ code: "ROOT" }, { code: "CHILD" }],
      sourceVersion: "1",
      requestedVersion: "2",
      dirtyAt: clock.nowDate(),
    },
    { organizationId: 3, code: null, searchVisible: false, sourceVersion: "1", dirtyAt: null },
  ]);
  await harness.sql`INSERT INTO organization_closure (ancestor_id,descendant_id,depth) VALUES(1,2,1)`;
  const retried = await processor().rebuild(requests, async () => {});
  expect(retried).toEqual({ published: [2], stale: [1, 3], failed: [] });
});

test("a missing source remains unpublished and cannot produce a deletion tombstone", async () => {
  const result = await processor().rebuild(await register([999]), async () => {});
  expect(result.failed.map((r) => r.targetId)).toEqual([999]);
  expect(await harness.db.select().from(organizationDocuments)).toMatchObject([
    {
      organizationId: 999,
      sourceVersion: null,
      requestedVersion: "1",
      searchVisible: false,
      rebuiltAt: null,
      dirtyAt: clock.nowDate(),
    },
  ]);
});

test("a build reads the target and ancestors from one consistent source snapshot", async () => {
  await seedTree();
  const requests = await register([2]);
  const worker = processor();
  const blocker = await harness.sql.reserve();
  let building: ReturnType<typeof worker.rebuild> | undefined;
  try {
    await blocker.unsafe("BEGIN");
    await blocker.unsafe("LOCK TABLE organization_closure IN ACCESS EXCLUSIVE MODE");
    building = worker.rebuild(requests, async () => {});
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

    expect((await building).published).toEqual([2]);
    const [row] = await harness.db.select().from(organizationDocuments);
    expect(row).toMatchObject({
      name: "Child",
      path: [{ name: "Root" }, { name: "Child" }],
    });
  } finally {
    await blocker.unsafe("ROLLBACK");
    blocker.release();
    await building;
  }
});

async function seedTree() {
  await seedOrgTree(harness.db, {
    id: 1,
    orgCode: "ROOT",
    orgName: "Root",
    status: OrganizationStatus.Pause,
    children: [{ id: 2, orgCode: "CHILD", orgName: "Child", status: OrganizationStatus.Disable }],
  });
}
