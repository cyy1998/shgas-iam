import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { publishUserDocument } from "@backend/documents/core/testing";
import { registerRebuilds } from "@backend/documents/core/update";
import { createDocumentFactsCacheRecord } from "@backend/documents/core/user/document";
import { createInternalUserDocumentQuery } from "@backend/documents/core/user/query";
import { createDocumentFactsReader } from "@backend/documents/core/user/subject-facts";
import {
  createCurrentUserDocumentProjectionBundle,
  createUserDocumentUpdateProcessor,
} from "@backend/documents/core/user/worker";
import { createSubjectAccessReader } from "@backend/identity/subject-access";
import { seedUser } from "@backend/platform/db/testing/seed";
import { UserStatus } from "@iam/contracts-core";
import { runWithOwnedTestResources } from "@iam/test-support/external-test-resources";
import { readUserPublicationRows, resetUserDocuments } from "../../support/documents-testkit";
import { createPostgresTestHarness } from "../support/postgres-test-harness";
import { createRedisTestHarness, type RedisTestScope } from "../support/redis-test-harness";

const observedAt = new Date("2026-10-26T10:00:00Z");
const clock = { nowDate: () => observedAt };
const subject = "10000000-0000-4000-8000-000000000001";
const secondSubject = "10000000-0000-4000-8000-000000000002";
let pg: Awaited<ReturnType<typeof createPostgresTestHarness>>;
let redis: Awaited<ReturnType<typeof createRedisTestHarness>>;
let scope: RedisTestScope;
beforeAll(async () => {
  pg = await createPostgresTestHarness();
  try {
    redis = createRedisTestHarness();
  } catch (error) {
    await pg.close();
    throw error;
  }
});
beforeEach(async () => {
  await resetUserDocuments(pg);
  await seedUser(pg.db, { id: 1, subjectIdentifier: subject, username: "first", name: "First" });
  scope = await redis.createScope();
});
afterEach(async () => {
  await redis?.reset();
});
afterAll(async () => {
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => pg?.close());
    lifecycle.registerCleanup(() => redis?.close());
  });
});

function processor(invalidate = scope.firstCache.invalidate) {
  return createUserDocumentUpdateProcessor({
    db: pg.db,
    clock,
    batchSize: 10,
    projection: createCurrentUserDocumentProjectionBundle(),
    subjectFactsCache: { invalidate },
  });
}

function register(...ids: number[]) {
  return pg.db.transaction((tx) => registerRebuilds(tx, "user", ids, observedAt));
}

async function seedInitialPublication() {
  const publication = await publishUserDocument(pg.db, 1);
  await scope.firstCache.write(createDocumentFactsCacheRecord(publication));
}

async function createSecondUser() {
  await seedUser(pg.db, {
    id: 2,
    subjectIdentifier: secondSubject,
    username: "second",
    name: "Second",
  });
}

test("a newer request fences only its stale member of an in-flight batch", async () => {
  await createSecondUser();
  const requests = await register(1, 2);
  const invalidated: string[] = [];
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const old = processor(async (id) => {
    invalidated.push(id);
  }).rebuild(requests, async () => {
    entered.resolve();
    await resume.promise;
  });
  void old.then(() => entered.reject(new Error("Batch ended before publication")), entered.reject);
  try {
    await entered.promise;
    await pg.sql`UPDATE "user" SET name='First updated' WHERE id=1`;
    const current = await processor().rebuild(await register(1), async () => {});
    expect(current.published).toEqual([1]);
  } finally {
    resume.resolve();
  }
  expect(await old).toEqual({ published: [2], stale: [1], failed: [] });
  expect(invalidated).toEqual([secondSubject]);
  expect(await readUserPublicationRows(pg.db)).toMatchObject([
    { userId: 1, sourceVersion: "2", name: "First updated", dirtyAt: null },
    { userId: 2, sourceVersion: "1", name: "Second", dirtyAt: null },
  ]);
});

test.each([UserStatus.Pause, UserStatus.Disable])(
  "a non-deleted %s account retains full directory/Facts while access stays disabled",
  async (status) => {
    await pg.sql`UPDATE "user" SET status=${status} WHERE id=1`;
    expect((await processor().rebuild(await register(1), async () => {})).published).toEqual([1]);
    const detail = await createInternalUserDocumentQuery(pg.db).getDetailByUsername("first", "internal");
    const facts = await createDocumentFactsReader({ db: pg.db, cache: scope.firstCache }).read(subject);
    expect(detail.status).toBe(status);
    expect(await createSubjectAccessReader(pg.db).read(subject)).toMatchObject({
      kind: "present",
      enabled: false,
    });
    expect(facts).toMatchObject({ kind: "document", facts: { profile: { username: "first" }, employments: [] } });
  },
);

test("a rebuild upgrades a legacy document beyond pending versions", async () => {
  await pg.sql`INSERT INTO user_document
    (user_id,subject_identifier,schema_version,source_version,requested_version,dirty_at,published_at,search_visible)
    VALUES (1,${subject},1,7,11,now(),now(),false)`;
  const requests = await register(1);
  expect(requests).toEqual([{ targetId: 1, version: "12" }]);
  expect((await processor().rebuild(requests, async () => {})).published).toEqual([1]);
  expect(await readUserPublicationRows(pg.db)).toMatchObject([
    { schemaVersion: 2, sourceVersion: "12", requestedVersion: "12", searchVisible: true, dirtyAt: null },
  ]);
  expect(await createDocumentFactsReader({ db: pg.db, cache: scope.firstCache }).read(subject)).toMatchObject({
    kind: "document",
    facts: { sourceVersion: "12" },
  });
});

test("a rejected publication preserves the old row and cache while siblings commit, then retries once", async () => {
  await createSecondUser();
  await seedInitialPublication();
  await pg.sql`UPDATE "user" SET name='Retry source' WHERE id=1`;
  const requests = await register(1, 2);
  const worker = processor();
  await pg.sql`ALTER TABLE user_document ADD CONSTRAINT reject_user CHECK (user_id <> 1 OR source_version <> 2)`;
  try {
    const result = await worker.rebuild(requests, async () => {});
    expect(result.failed.map((r) => r.targetId)).toEqual([1]);
    expect(result.published).toEqual([2]);
    expect(await readUserPublicationRows(pg.db)).toMatchObject([
      { userId: 1, name: "First", sourceVersion: "1", requestedVersion: "2", dirtyAt: observedAt },
      { userId: 2, name: "Second", sourceVersion: "1", dirtyAt: null },
    ]);
    expect((await scope.readPublishedUserDocumentRecord(subject))?.sourceVersion).toBe("1");
  } finally {
    await pg.sql`ALTER TABLE user_document DROP CONSTRAINT reject_user`;
  }
  expect(await worker.rebuild(requests, async () => {})).toEqual({ published: [1], stale: [2], failed: [] });
  expect((await readUserPublicationRows(pg.db))[0]).toMatchObject({
    name: "Retry source",
    sourceVersion: "2",
    dirtyAt: null,
  });
  expect(await scope.readPublishedUserDocumentRecord(subject)).toBeNull();
});

test("publication deletes the previous Facts and reads back the committed tombstone", async () => {
  await seedInitialPublication();
  await pg.sql`UPDATE "user" SET is_delete=true WHERE id=1`;
  const requests = await register(1);
  expect((await scope.readPublishedUserDocumentRecord(subject))?.kind).toBe("document");
  expect((await processor().rebuild(requests, async () => {})).published).toEqual([1]);
  expect(await scope.readPublishedUserDocumentRecord(subject)).toBeNull();
  const reader = createDocumentFactsReader({ db: pg.db, cache: scope.firstCache });
  expect(await reader.read(subject)).toMatchObject({ kind: "tombstone", record: { sourceVersion: "2" } });
  expect((await scope.readPublishedUserDocumentRecord(subject))?.kind).toBe("tombstone");
});

test("a failed cache deletion leaves the PostgreSQL publication committed", async () => {
  await seedInitialPublication();
  await pg.sql`UPDATE "user" SET name='Updated' WHERE id=1`;
  const attempted: { id: string; name: string | null | undefined }[] = [];
  const worker = processor(async (id) => {
    const [document] = await readUserPublicationRows(pg.db);
    attempted.push({ id, name: document?.name });
    throw new Error("Redis unavailable");
  });
  const requests = await register(1);
  expect((await worker.rebuild(requests, async () => {})).published).toEqual([1]);
  expect((await worker.rebuild(requests, async () => {})).stale).toEqual([1]);
  expect(attempted).toEqual([{ id: subject, name: "Updated" }]);
  expect(await readUserPublicationRows(pg.db)).toMatchObject([{ sourceVersion: "2", dirtyAt: null }]);
  expect((await scope.readPublishedUserDocumentRecord(subject))?.sourceVersion).toBe("1");
});
