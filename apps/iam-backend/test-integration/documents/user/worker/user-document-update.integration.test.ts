import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createDocumentFactsCacheRecord } from "@backend/documents/core/user/document";
import { createUserDocumentInvalidation, type UserDocumentSourceChange } from "@backend/documents/core/user/producer";
import { createInternalUserDocumentQueryRepository } from "@backend/documents/core/user/query/internal-user-query.repository";
import { createInternalUserDocumentQueryService } from "@backend/documents/core/user/query/internal-user-query.service";
import { createDocumentFactsReader, createSubjectFactsReader } from "@backend/documents/core/user/subject-facts";
import type { RebuildUserDocumentJobPayload, UserDocumentOutboxJobPayload } from "@backend/documents/core/user/worker";
import {
  createCurrentUserDocumentProjectionBundle,
  createUserDocumentUpdateProcessor,
} from "@backend/documents/core/user/worker";
import { createSubjectAccessStore } from "@backend/identity/subject-access";
import {
  organizationResponsibilityAssignments,
  userDocumentOutboxEntries,
  users,
} from "@backend/platform/db/schema/public";
import { roleAssignments } from "@backend/platform/db/schema/role-assignments";
import {
  seedClient,
  seedDefaultOrganizationResponsibilityTypes,
  seedEmployment,
  seedOrganization,
  seedOrgTree,
  seedPosition,
  seedRole,
  seedRoleAssignment,
  seedUser,
} from "@backend/platform/db/testing/seed";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import {
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationType,
  RoleAssignmentTargetType,
  UserStatus,
} from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { runWithOwnedTestResources } from "@iam/test-support/external-test-resources";
import { eq } from "drizzle-orm";
import {
  publishReadyUser,
  readUserPublicationRows,
  readUserRebuildStates,
  resetUserDocuments,
} from "../../support/documents-testkit";
import { createPostgresTestHarness } from "../support/postgres-test-harness";
import { createRedisTestHarness, type RedisTestScope } from "../support/redis-test-harness";

const observedAt = new Date("2026-10-26T10:00:00Z");
const clock = { nowDate: () => observedAt };
const logger = { info() {}, warn() {}, error() {} };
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
  await seedDefaultOrganizationResponsibilityTypes(pg.db);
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

function runtime(
  scope: RedisTestScope,
  options: {
    invalidate?: (subjectIdentifier: string) => Promise<void>;
    projection?: ReturnType<typeof createCurrentUserDocumentProjectionBundle>;
  } = {},
) {
  const jobs: Array<
    | { kind: "outbox"; payload: UserDocumentOutboxJobPayload }
    | { kind: "rebuild"; payload: RebuildUserDocumentJobPayload }
  > = [];
  let failWake = false;
  const jobProducer = {
    async enqueueOutboxEntries(payloads: UserDocumentOutboxJobPayload[]) {
      if (failWake) throw new Error("QueueUnavailable");
      jobs.push(...payloads.map((payload) => ({ kind: "outbox" as const, payload })));
      return { enqueued: payloads.length, jobIds: payloads.map(() => randomUUID()) };
    },
    async enqueueRebuildJobs(payloads: RebuildUserDocumentJobPayload[]) {
      if (failWake) throw new Error("QueueUnavailable");
      jobs.push(...payloads.map((payload) => ({ kind: "rebuild" as const, payload })));
      return { enqueued: payloads.length, jobIds: payloads.map(() => randomUUID()) };
    },
  };
  const uow = createUnitOfWork({
    db: pg.db,
    logger,
    createTxPorts: (tx, lifecycle) => ({
      db: tx,
      invalidation: createUserDocumentInvalidation({ db: tx, lifecycle, jobProducer, clock }),
    }),
  });
  const processor = createUserDocumentUpdateProcessor({
    db: pg.db,
    jobProducer,
    clock,
    batchSize: 10,
    projection: options.projection ?? createCurrentUserDocumentProjectionBundle(),
    subjectFactsCache: { invalidate: options.invalidate ?? scope.firstCache.invalidate },
  });
  return {
    uow,
    processor,
    jobs,
    setWakeFailure(value: boolean) {
      failWake = value;
    },
    async record(changes: readonly UserDocumentSourceChange[]) {
      await uow.transaction(async (tx) => {
        await tx.invalidation.recordChanges(changes);
      });
    },
    async drain() {
      for (let job = jobs.shift(); job; job = jobs.shift()) {
        if (job.kind === "outbox") await processor.processOutbox(job.payload);
        else await processor.process(job.payload);
      }
    },
  };
}

async function batchRequests(context: ReturnType<typeof runtime>) {
  const requests: RebuildUserDocumentJobPayload[] = [];
  for (let job = context.jobs.shift(); job; job = context.jobs.shift()) {
    if (job.kind === "outbox") await context.processor.processOutbox(job.payload);
    else requests.push(job.payload);
  }
  return requests;
}

async function seedInitialPublication() {
  const publication = await publishReadyUser(pg.db, 1, observedAt);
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
  const projection = createCurrentUserDocumentProjectionBundle();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const context = runtime(scope, {
    projection: {
      ...projection,
      createBuilder(input) {
        const builder = projection.createBuilder(input);
        return {
          ...builder,
          async buildManyResults(targets) {
            const results = await builder.buildManyResults(targets);
            entered.resolve();
            await resume.promise;
            return results;
          },
        };
      },
    },
  });
  await context.record([
    { kind: "user", userId: 1 },
    { kind: "user", userId: 2 },
  ]);
  const requests = await batchRequests(context);
  const oldBatch = context.processor.processBatch(requests);
  void oldBatch.catch((error) => entered.reject(error));
  let oldResult: Awaited<typeof oldBatch> | undefined;
  try {
    await entered.promise;
    const replacement = runtime(scope);
    await replacement.uow.transaction(async (tx) => {
      await tx.db.update(users).set({ name: "First updated" }).where(eq(users.id, 1));
      await tx.invalidation.recordChanges([{ kind: "user", userId: 1 }]);
    });
    const current = await replacement.processor.processBatch(await batchRequests(replacement));
    expect(current).toMatchObject({ rebuilt: 1 });
  } finally {
    resume.resolve();
    oldResult = await oldBatch;
  }
  const documents = await pg.sql`SELECT user_id,source_version,name FROM user_document ORDER BY user_id`;
  expect(oldResult).toMatchObject({ rebuilt: 1, stale: 1 });
  expect([...documents]).toEqual([
    { user_id: 1, source_version: "2", name: "First updated" },
    { user_id: 2, source_version: "1", name: "Second" },
  ]);
});

test.each([UserStatus.Pause, UserStatus.Disable])(
  "a non-deleted %s account retains full directory/Facts while access stays disabled",
  async (status) => {
    const context = runtime(scope);
    await context.uow.transaction(async (tx) => {
      await tx.db.update(users).set({ status }).where(eq(users.id, 1));
      await tx.invalidation.recordChanges([{ kind: "user", userId: 1 }]);
    });
    await context.drain();
    const detail = await createInternalUserDocumentQueryService({
      documentRepository: createInternalUserDocumentQueryRepository(pg.db),
    }).getDetailByUsername("first", "internal");
    const facts = await createDocumentFactsReader({ db: pg.db, cache: scope.firstCache }).read(subject);
    expect(detail.status).toBe(status);
    expect(await createSubjectAccessStore({ db: pg.db, redis: scope.firstRedis }).read(subject)).toMatchObject({
      kind: "present",
      enabled: false,
    });
    expect(facts).toMatchObject({ kind: "document", facts: { profile: { username: "first" }, employments: [] } });
  },
);

test.each([
  { stateVersion: null, expectedVersion: "8" },
  { stateVersion: "3", expectedVersion: "8" },
  { stateVersion: "11", expectedVersion: "12" },
])(
  "backfill supersedes a v1 publication with Rebuild State $stateVersion",
  async ({ stateVersion, expectedVersion }) => {
    const context = runtime(scope);
    await pg.sql`INSERT INTO user_document (user_id, subject_identifier, schema_version, source_version, published_at, search_visible)
    VALUES (1, ${subject}, 1, 7, now(), false)`;
    if (stateVersion !== null) {
      await pg.sql`INSERT INTO user_document_rebuild_state (user_id, version) VALUES (1, ${stateVersion})`;
    }
    await context.processor.backfillAllUsers();
    await context.drain();
    const [stored] = await readUserPublicationRows(pg.db);
    const [state] = await readUserRebuildStates(pg.db);
    const facts = await createDocumentFactsReader({ db: pg.db, cache: scope.firstCache }).read(subject);
    expect(stored).toMatchObject({ schemaVersion: 2, sourceVersion: expectedVersion, searchVisible: true });
    expect(state).toMatchObject({ status: "processed", version: expectedVersion });
    expect(facts).toMatchObject({ kind: "document", facts: { sourceVersion: expectedVersion } });
  },
);

test("lost Outbox wakeups retain direct ended-user obligations and replay does not advance their version", async () => {
  const context = runtime(scope);
  context.setWakeFailure(true);
  await context.record([
    { kind: "employment", userId: 1 },
    { kind: "organization-responsibility-assignment", userId: 1 },
  ]);
  const pending = await pg.db.select().from(userDocumentOutboxEntries);
  expect(pending.map(({ status }) => status)).toEqual(["pending", "pending"]);
  context.setWakeFailure(false);
  await context.processor.repairFailedOrStale({ staleBefore: observedAt, limit: 10 });
  await context.drain();
  const [first] = await readUserRebuildStates(pg.db);
  for (const entry of pending) await context.processor.processOutbox({ outboxId: entry.id });
  await context.drain();
  const [replayed] = await readUserRebuildStates(pg.db);
  expect(first).toMatchObject({ userId: 1, version: "2", status: "processed" });
  expect(replayed?.version).toBe(first?.version);
  const cached = await createSubjectFactsReader({ db: pg.db, cache: scope.firstCache }).read(subject);
  expect(cached?.sourceVersion).toBe("2");
});

const sources: Array<{ label: string; change: UserDocumentSourceChange; userIds: number[] }> = [
  { label: "user", change: { kind: "user", userId: 1 }, userIds: [1] },
  { label: "employment", change: { kind: "employment", userId: 1 }, userIds: [1] },
  {
    label: "responsibility holder",
    change: { kind: "organization-responsibility-assignment", userId: 2 },
    userIds: [2],
  },
  {
    label: "responsibility catalog",
    change: { kind: "organization-responsibility-type", typeCodes: ["head"] },
    userIds: [2],
  },
  {
    label: "organization and cross-tree holder",
    change: { kind: "organization", organizationId: 10 },
    userIds: [1, 2],
  },
  {
    label: "organization attribute on ancestor",
    change: { kind: "organization-custom-attributes", organizationId: 10 },
    userIds: [],
  },
  {
    label: "organization attribute on direct target",
    change: { kind: "organization-custom-attributes", organizationId: 11 },
    userIds: [1, 2],
  },
  { label: "position", change: { kind: "position", positionId: 10 }, userIds: [1, 2] },
  { label: "role's three target kinds", change: { kind: "role", roleId: 10 }, userIds: [1, 2] },
  {
    label: "removed employment assignment target",
    change: { kind: "role-assignment", targetType: RoleAssignmentTargetType.Employment, targetId: 100 },
    userIds: [1],
  },
  {
    label: "removed position assignment target",
    change: { kind: "role-assignment", targetType: RoleAssignmentTargetType.Position, targetId: 10 },
    userIds: [1, 2],
  },
  {
    label: "removed organization assignment target",
    change: { kind: "role-assignment", targetType: RoleAssignmentTargetType.Organization, targetId: 10 },
    userIds: [1],
  },
];

test("each source change registers and wakes only its affected users", async () => {
  await seedAssociations();
  const context = runtime(scope);
  const versions = new Map<number, number>();
  const pending = new Map<number, RebuildUserDocumentJobPayload>();
  const readWork = () => readUserRebuildStates(pg.db);
  const liveChanges = sources.filter(({ change }) => change.kind !== "role-assignment");
  const removedAssignments = sources.filter(({ change }) => change.kind === "role-assignment");

  for (const changes of [liveChanges, removedAssignments]) {
    if (changes === removedAssignments) await pg.db.delete(roleAssignments);
    const before = await readWork();
    await context.record(changes.map(({ change }) => change));
    expect(await readWork()).toEqual(before);
    const outbox = context.jobs.splice(0);
    expect(outbox).toHaveLength(changes.length);

    for (const [index, { label, userIds }] of changes.entries()) {
      const job = outbox[index];
      if (job?.kind !== "outbox") throw new Error(`Outbox wake missing for ${label}`);
      await context.processor.processOutbox(job.payload);
      const requests = await batchRequests(context);
      for (const userId of userIds) versions.set(userId, (versions.get(userId) ?? 0) + 1);
      expect(
        requests.map(({ userId, version }) => ({ userId, version })),
        label,
      ).toEqual(userIds.map((userId) => ({ userId, version: String(versions.get(userId)) })));
      for (const request of requests) pending.set(request.userId, request);
    }
  }
  expect((await readWork()).map(({ userId, version }) => [userId, version])).toEqual(
    [...versions].sort(([left], [right]) => left - right).map(([userId, version]) => [userId, String(version)]),
  );

  await context.processor.processBatch([...pending.values()]);
  for (const [userId, version] of versions) {
    const cached = await createDocumentFactsReader({ db: pg.db, cache: scope.firstCache }).read(
      userId === 1 ? subject : secondSubject,
    );
    expect(cached).toMatchObject({ kind: "document", record: { sourceVersion: String(version) } });
  }
  expect(await readWork()).toMatchObject([
    { userId: 1, status: "processed" },
    { userId: 2, status: "processed" },
  ]);
});

test("committed source metadata survives expansion and reaches its rebuild wake-up", async () => {
  const context = runtime(scope);
  const metadata = { requestId: "user-document-request", traceId: "user-document-trace" };
  await context.uow.transaction(
    async (tx) => {
      await tx.invalidation.recordChanges([{ kind: "employment", userId: 1 }]);
    },
    { observability: metadata },
  );
  const job = context.jobs.shift();
  if (job?.kind !== "outbox") throw new Error("Missing source wake-up");
  await context.processor.processOutbox(job.payload);
  expect(context.jobs).toMatchObject([{ kind: "rebuild", payload: { userId: 1, ...metadata } }]);
  const [entry] = await pg.db.select().from(userDocumentOutboxEntries);
  expect(entry).toMatchObject({
    source: { change: { kind: "employment", userId: 1 }, ...metadata },
    status: "processed",
  });
});

test("a source with no associated users completes an empty receipt without inventing rebuild work", async () => {
  const context = runtime(scope);
  await context.record([{ kind: "role", roleId: 999 }]);
  await context.drain();
  const [entry] = await pg.db.select().from(userDocumentOutboxEntries);
  const states = await readUserRebuildStates(pg.db);
  expect(entry).toMatchObject({ status: "processed", rebuildRequests: [] });
  expect(states).toEqual([]);
});

test("source rollback leaves neither Outbox nor rebuild obligations", async () => {
  const context = runtime(scope);
  const failure = await captureRejection(
    context.uow.transaction(async (tx) => {
      await tx.invalidation.recordChanges([{ kind: "user", userId: 1 }]);
      throw new Error("SourceRejected");
    }),
  );
  const entries = await pg.db.select().from(userDocumentOutboxEntries);
  const rebuilds = await readUserRebuildStates(pg.db);
  expect(failure).toBeInstanceOf(Error);
  expect(entries).toEqual([]);
  expect(rebuilds).toEqual([]);
  expect(context.jobs).toEqual([]);
});

async function seedAssociations() {
  await createSecondUser();
  await seedPosition(pg.db, { id: 10, posCode: "POSITION" });
  await seedOrgTree(pg.db, {
    id: 10,
    orgCode: "ROOT",
    orgType: OrganizationType.Company,
    children: [{ id: 11, orgCode: "CHILD", businessParentId: 10 }],
  });
  await seedOrganization(pg.db, { id: 20, orgCode: "OUTSIDE", orgType: OrganizationType.Company });
  await seedEmployment(pg.db, { id: 100, userId: 1, orgId: 11, posId: 10, startTime: "2026-01-01" });
  await seedEmployment(pg.db, { id: 101, userId: 2, orgId: 20, posId: 10, startTime: "2026-01-01" });
  await pg.db.insert(organizationResponsibilityAssignments).values({
    employmentId: 101,
    targetOrganizationId: 11,
    typeCode: "head",
    openCardinality: OrganizationResponsibilityAssignmentCardinality.Single,
    status: OrganizationResponsibilityAssignmentStatus.Enable,
    startTime: new Date("2026-01-01T00:00:00Z"),
  });
  const client = await seedClient(pg.db, { id: 10, clientCode: "CLIENT" });
  await seedRole(pg.db, { id: 10, clientId: client.id, roleCode: "ROLE" });
  await seedRoleAssignment(pg.db, { roleId: 10, targetType: RoleAssignmentTargetType.Employment, targetId: 100 });
  await seedRoleAssignment(pg.db, { roleId: 10, targetType: RoleAssignmentTargetType.Position, targetId: 10 });
  await seedRoleAssignment(pg.db, {
    roleId: 10,
    targetType: RoleAssignmentTargetType.Organization,
    targetId: 10,
    includeDescendants: true,
  });
}

test("User Document row and processed state roll back atomically before retry", async () => {
  const context = runtime(scope);
  await seedInitialPublication();
  await context.uow.transaction(async (tx) => {
    await tx.db.update(users).set({ name: "Retry source" }).where(eq(users.id, 1));
    await tx.invalidation.recordChanges([{ kind: "user", userId: 1 }]);
  });
  const wake = context.jobs.shift();
  if (wake?.kind !== "outbox") throw new Error("Missing next wake");
  await context.processor.processOutbox(wake.payload);
  const rebuild = context.jobs.shift();
  if (rebuild?.kind !== "rebuild") throw new Error("Missing next rebuild");
  const prepared = await context.processor.prepareRebuild({ targetId: 1, version: "2" });
  if (!prepared) throw new Error("Missing next candidate");
  await pg.sql.unsafe(`
    CREATE FUNCTION reject_pending_publication() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.status = 'processed' AND NEW.user_id = 1 THEN
          RAISE EXCEPTION 'test rebuild receipt rejected';
        END IF;
        RETURN NEW;
      END;
    $$
  `);
  await pg.sql.unsafe(
    "CREATE TRIGGER reject_pending_publication BEFORE UPDATE ON user_document_rebuild_state FOR EACH ROW EXECUTE FUNCTION reject_pending_publication()",
  );
  let failure: unknown;
  try {
    await context.processor.publishPrepared(prepared);
  } catch (error) {
    failure = error;
  } finally {
    await pg.sql.unsafe("DROP TRIGGER reject_pending_publication ON user_document_rebuild_state");
    await pg.sql.unsafe("DROP FUNCTION reject_pending_publication()");
  }
  const [stored] = await readUserPublicationRows(pg.db),
    [state] = await readUserRebuildStates(pg.db);
  const cached = await scope.readPublishedUserDocumentRecord(subject);
  expect(failure).toBeInstanceOf(Error);
  expect(stored).toMatchObject({ sourceVersion: "1", name: "First" });
  expect(state).toMatchObject({
    version: "2",
    status: "failed",
  });
  expect(cached?.sourceVersion).toBe("1");
  const result = await context.processor.process(rebuild.payload),
    [retried] = await readUserPublicationRows(pg.db),
    [completed] = await readUserRebuildStates(pg.db);
  expect(result.status).toBe("rebuilt");
  expect(retried).toMatchObject({ sourceVersion: "2", name: "Retry source" });
  expect(completed).toMatchObject({
    status: "processed",
  });
});

test("publication deletes the previous Facts and reads back the committed tombstone", async () => {
  await seedInitialPublication();
  const context = runtime(scope);
  await context.uow.transaction(async (tx) => {
    await tx.db.update(users).set({ isDelete: true }).where(eq(users.id, 1));
    await tx.invalidation.recordChanges([{ kind: "user", userId: 1 }]);
  });
  expect((await scope.readPublishedUserDocumentRecord(subject))?.kind).toBe("document");
  await context.drain();
  expect(await scope.readPublishedUserDocumentRecord(subject)).toBeNull();
  const reader = createDocumentFactsReader({ db: pg.db, cache: scope.firstCache });
  expect(await reader.read(subject)).toMatchObject({ kind: "tombstone", record: { sourceVersion: "2" } });
  expect((await scope.readPublishedUserDocumentRecord(subject))?.kind).toBe("tombstone");
});

test("a failed cache deletion leaves the PostgreSQL publication processed", async () => {
  await seedInitialPublication();
  const attempted: string[] = [];
  const context = runtime(scope, {
    async invalidate(id) {
      const [document] = await readUserPublicationRows(pg.db);
      expect(document?.name).toBe("Updated");
      attempted.push(id);
      throw new Error("Redis unavailable");
    },
  });
  await context.uow.transaction(async (tx) => {
    await tx.db.update(users).set({ name: "Updated" }).where(eq(users.id, 1));
    await tx.invalidation.recordChanges([{ kind: "user", userId: 1 }]);
  });
  await context.drain();
  expect(attempted).toEqual([subject]);
  expect(await readUserRebuildStates(pg.db)).toMatchObject([{ status: "processed", version: "2" }]);
  expect((await scope.readPublishedUserDocumentRecord(subject))?.sourceVersion).toBe("1");
});
