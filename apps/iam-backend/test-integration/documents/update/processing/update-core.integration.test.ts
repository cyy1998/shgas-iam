import { expect, test } from "bun:test";
import { createOrganizationDocumentProcessor } from "@backend/documents/core/organization/worker";
import { registerRebuilds } from "@backend/documents/core/update";
import { customAttributeDefinitions, organizationDocuments } from "@backend/platform/db/schema/public";
import { seedOrganization } from "@backend/platform/db/testing/seed";
import { captureRejection } from "@iam/test-support/assertions";
import { sql } from "drizzle-orm";
import { resetOrganizationDocuments, useDocumentsPostgres } from "../../support/documents-testkit";

const harness = useDocumentsPostgres({ reset: resetOrganizationDocuments });
const first = new Date("2026-10-26T10:00:00Z");
const later = new Date("2026-10-27T10:00:00Z");

function register(ids: number[], at = first) {
  return harness.db.transaction((tx) => registerRebuilds(tx, "organization", ids, at));
}

function processor() {
  return createOrganizationDocumentProcessor({ db: harness.db, clock: { nowDate: () => later } });
}

test("concurrent registrations in opposite order advance both targets without losing their first dirty time", async () => {
  await register([1, 2]);
  const requests = await Promise.all([register([2, 1], later), register([1, 2], later)]);
  for (const id of [1, 2]) {
    expect(
      requests
        .flat()
        .filter((r) => r.targetId === id)
        .map((r) => r.version)
        .sort(),
    ).toEqual(["2", "3"]);
  }
  expect(
    await harness.db.select().from(organizationDocuments).orderBy(organizationDocuments.organizationId),
  ).toMatchObject([
    {
      organizationId: 1,
      requestedVersion: "3",
      dirtyAt: first,
      sourceVersion: null,
      schemaVersion: null,
      rebuiltAt: null,
      searchVisible: false,
    },
    {
      organizationId: 2,
      requestedVersion: "3",
      dirtyAt: first,
      sourceVersion: null,
      schemaVersion: null,
      rebuiltAt: null,
      searchVisible: false,
    },
  ]);
});

test("a failure late in a large registration rolls back new and existing targets together", async () => {
  const ids = Array.from({ length: 2_001 }, (_, i) => i + 1);
  await register([1]);
  await harness.sql`ALTER TABLE organization_document ADD CONSTRAINT reject_last CHECK (organization_id <> 2001)`;
  try {
    expect(await captureRejection(register(ids, later))).toBeInstanceOf(Error);
    expect(await harness.db.select().from(organizationDocuments)).toMatchObject([
      { organizationId: 1, requestedVersion: "1", dirtyAt: first },
    ]);
  } finally {
    await harness.sql`ALTER TABLE organization_document DROP CONSTRAINT reject_last`;
  }
  const retry = await register(ids, later);
  expect(retry).toEqual(ids.map((targetId) => ({ targetId, version: targetId === 1 ? "2" : "1" })));
});

test("versions beyond Number precision fence older requests and a duplicate cannot republish changed facts", async () => {
  await seedOrganization(harness.db, { id: 1, orgCode: "ROOT", orgName: "Original" });
  await harness.sql`INSERT INTO organization_document (organization_id, requested_version, dirty_at, search_visible)
    VALUES(1,9007199254740991,now(),false)`;
  const old = await register([1]);
  const next = await register([1]);
  expect(old).toEqual([{ targetId: 1, version: "9007199254740992" }]);
  expect(next).toEqual([{ targetId: 1, version: "9007199254740993" }]);
  const worker = processor();
  expect(await worker.rebuild(old, async () => {})).toEqual({ published: [], stale: [1], failed: [] });
  expect(await worker.rebuild(next, async () => {})).toEqual({ published: [1], stale: [], failed: [] });
  await harness.sql`UPDATE organization SET org_name='Not requested'`;
  expect(await worker.rebuild(next, async () => {})).toEqual({ published: [], stale: [1], failed: [] });
  expect(await harness.db.select().from(organizationDocuments)).toMatchObject([
    { sourceVersion: "9007199254740993", requestedVersion: "9007199254740993", dirtyAt: null, name: "Original" },
  ]);
  await register([1], later);
  expect(await harness.db.select().from(organizationDocuments)).toMatchObject([
    { sourceVersion: "9007199254740993", requestedVersion: "9007199254740994", dirtyAt: later, name: "Original" },
  ]);
});

test("overlapping publication attempts commit each target only once", async () => {
  for (const id of [1, 2]) await seedOrganization(harness.db, { id, orgCode: `ORG-${id}` });
  const requests = await register([1, 2]);
  const results = await Promise.all(
    [requests, requests.toReversed()].map((batch) => processor().rebuild(batch, async () => {})),
  );
  expect(results.flatMap((r) => r.failed)).toEqual([]);
  expect(results.flatMap((r) => r.published).sort()).toEqual([1, 2]);
  expect(results.flatMap((r) => r.stale).sort()).toEqual([1, 2]);
});

test("a rejected attempt rolls back its transaction and leaves the requested version retryable", async () => {
  await seedOrganization(harness.db, { id: 1, orgCode: "ORG" });
  const requests = await register([1]);
  const worker = processor();
  const failure = new Error("Attempt no longer active");
  const result = await worker.rebuild(requests, async (tx) => {
    await tx.execute(sql`UPDATE organization SET org_name='Uncommitted' WHERE id=1`);
    throw failure;
  });
  expect(result).toEqual({ published: [], stale: [], failed: [{ targetId: 1, error: failure }] });
  expect(await harness.sql`SELECT org_name FROM organization WHERE org_name='Uncommitted'`).toHaveLength(0);
  expect(await harness.db.select().from(organizationDocuments)).toMatchObject([
    { requestedVersion: "1", dirtyAt: first, sourceVersion: null },
  ]);
  expect(await worker.rebuild(requests, async () => {})).toEqual({ published: [1], stale: [], failed: [] });
});

test("UTF-8 publication batches split at one MiB and a single larger document remains publishable", async () => {
  await harness.db
    .insert(customAttributeDefinitions)
    .values({ entityType: "organization", code: "notes", valueType: "text", displayName: "Notes" });
  const sizes = [100_000, 200_000, 200_000, 400_000];
  for (const [i, size] of sizes.entries()) {
    await seedOrganization(harness.db, {
      id: i + 1,
      orgCode: `ORG-${i}`,
      customAttributes: { notes: "界".repeat(size) },
    });
  }
  const requests = await register([1, 2, 3, 4]);
  const groups: number[][] = [];
  const result = await processor().rebuild(requests, async (_tx, batch) => {
    groups.push(batch.map((r) => r.targetId));
  });
  expect(groups).toEqual([[1, 2], [3], [4]]);
  expect(result.published).toEqual([1, 2, 3, 4]);
  const rows =
    await harness.sql`SELECT length(custom_attributes->>'notes') AS size FROM organization_document ORDER BY organization_id`;
  expect(rows.map((row) => row.size)).toEqual(sizes);
});

test.each([1, 2])("a publication retries at most once after %i serialization failures", async (failures) => {
  await seedOrganization(harness.db, { id: 1, orgCode: "ORG" });
  const requests = await register([1]);
  await harness.sql`
    CREATE SEQUENCE publication_attempt;
    CREATE FUNCTION abort_publication() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('publication_attempt') <= TG_ARGV[0]::int THEN
          RAISE serialization_failure;
        END IF;
        RETURN NEW;
      END;
    $$;
  `.simple();
  try {
    await harness.sql.unsafe(`CREATE TRIGGER abort_publication BEFORE UPDATE ON organization_document
      FOR EACH ROW EXECUTE FUNCTION abort_publication('${failures}')`);
    const guards: number[][] = [];
    const result = await processor().rebuild(requests, async (_tx, batch) => {
      guards.push(batch.map((r) => r.targetId));
    });
    expect(guards).toEqual([[1], [1]]);
    expect(result.published).toEqual(failures === 1 ? [1] : []);
    expect(result.failed.map((r) => r.targetId)).toEqual(failures === 1 ? [] : [1]);
    expect(await harness.db.select().from(organizationDocuments)).toMatchObject([
      { sourceVersion: failures === 1 ? "1" : null, dirtyAt: failures === 1 ? null : first },
    ]);
  } finally {
    await harness.sql`
      DROP TRIGGER IF EXISTS abort_publication ON organization_document;
      DROP FUNCTION abort_publication();
      DROP SEQUENCE publication_attempt;
    `.simple();
  }
});
