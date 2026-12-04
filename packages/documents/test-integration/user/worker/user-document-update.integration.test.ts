import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  OrganizationResponsibilityAssignmentStatus,
  OrganizationResponsibilityTypeCode,
  OrganizationType,
  RoleAssignmentTargetType,
  UserStatus,
} from "@iam/contracts";
import {
  organizationResponsibilityAssignments,
  userDocumentOutboxEntries,
  userDocumentRebuildStates,
  userDocuments,
  users,
} from "@iam/db/schema";
import { roleAssignments } from "@iam/db/schema/role-assignments";
import {
  seedClient,
  seedEmployment,
  seedOrganization,
  seedOrgTree,
  seedPosition,
  seedRole,
  seedUser,
} from "@iam/db/testing/seed";
import { createSubjectAccessRepair } from "@iam/subject-access/recovery";
import { runWithOwnedTestResources } from "@iam/test-support/external-test-resources";
import { createUnitOfWork } from "@iam/unit-of-work";
import { eq } from "drizzle-orm";
import { createUserDocumentInvalidation, type UserDocumentSourceChange } from "../../../src/user/producer";
import { createInternalUserDocumentQueryRepository } from "../../../src/user/query/internal-user-query.repository";
import { createInternalUserDocumentQueryService } from "../../../src/user/query/internal-user-query.service";
import type { DocumentFactsCacheRecord } from "../../../src/user/subject-facts";
import { createDocumentFactsReader, createSubjectFactsReader } from "../../../src/user/subject-facts";
import type { RebuildUserDocumentJobPayload, UserDocumentOutboxJobPayload } from "../../../src/user/worker";
import {
  createCurrentUserDocumentProjectionBundle,
  createSubjectAccessAuthorityRepository,
  createUserDocumentUpdateProcessor,
} from "../../../src/user/worker";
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
  await pg.reset();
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
    logger?: { warn(data: unknown, message: string): void };
    publish?: (record: DocumentFactsCacheRecord) => ReturnType<RedisTestScope["firstFactsPublisher"]["publish"]>;
    repair?: { repairSubject(subjectIdentifier: string): Promise<unknown> };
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
    logger: options.logger ?? logger,
    batchSize: 10,
    projection: options.projection ?? createCurrentUserDocumentProjectionBundle(),
    subjectFactsPublisher: { publish: options.publish ?? scope.firstFactsPublisher.publish },
    subjectAccessRepair: options.repair ?? {
      async repairSubject() {
        return { status: "stable" };
      },
    },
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

test("a missing post-publication registration cannot acknowledge the corresponding document", async () => {
  await createSecondUser();
  const context = runtime(scope);
  await context.record([
    { kind: "user", userId: 1 },
    { kind: "user", userId: 2 },
  ]);
  const requests = await batchRequests(context);
  await pg.sql.unsafe(`CREATE FUNCTION suppress_post_registration() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.user_id=1 AND NEW.post_publication_status='pending' THEN RETURN NULL; END IF; RETURN NEW; END $$`);
  await pg.sql.unsafe(
    "CREATE TRIGGER suppress_post_registration BEFORE UPDATE ON user_document_rebuild_state FOR EACH ROW EXECUTE FUNCTION suppress_post_registration()",
  );
  let failure: unknown;
  try {
    await context.processor.processBatch(requests);
  } catch (error) {
    failure = error;
  } finally {
    await pg.sql.unsafe("DROP TRIGGER suppress_post_registration ON user_document_rebuild_state");
    await pg.sql.unsafe("DROP FUNCTION suppress_post_registration()");
  }
  const documents = await pg.sql`SELECT user_id FROM user_document ORDER BY user_id`;
  const work =
    await pg.sql`SELECT user_id,status,post_publication_status FROM user_document_rebuild_state ORDER BY user_id`;
  expect(failure).toBeInstanceOf(AggregateError);
  expect([...documents]).toEqual([{ user_id: 2 }]);
  expect([...work]).toEqual([
    { user_id: 1, status: "failed", post_publication_status: null },
    { user_id: 2, status: "processed", post_publication_status: "processed" },
  ]);
});

function accessRuntime(scope: RedisTestScope, publish?: NonNullable<Parameters<typeof runtime>[1]>["publish"]) {
  const authority = createSubjectAccessAuthorityRepository({
    db: pg.db,
    subjectFactsPublisher: scope.firstFactsPublisher,
  });
  const access = createSubjectAccessRepair({
    barrier: scope.subjectAccessBarrier,
    backlog: scope.subjectAccessStore,
    authority,
    logger,
    retryDelayMs: 1,
  });
  return { context: runtime(scope, { publish, repair: access }), authority, access };
}

async function commitDeletion(context: ReturnType<typeof runtime>, scope: RedisTestScope) {
  const deleting = await scope.subjectAccessBarrier.beginBlocking(subject);
  await context.uow.transaction(async (tx) => {
    await tx.db.update(users).set({ isDelete: true }).where(eq(users.id, 1));
    await tx.invalidation.recordChanges([{ kind: "user", userId: 1 }]);
  });
  // Represent the recoverable gap after source commit and before lifecycle finalization.
  await scope.subjectAccessBarrier.prepareRepair(deleting, "disabled");
}

async function settleBarrier(
  scope: RedisTestScope,
  access: ReturnType<typeof createSubjectAccessRepair>,
  state: "enabled" | "disabled",
) {
  const deadline = performance.now() + 2_000;
  let observed = await scope.subjectAccessBarrier.read(subject);
  while (observed.state !== state && performance.now() < deadline) {
    await access.repairPending({ limit: 1 });
    observed = await scope.subjectAccessBarrier.read(subject);
  }
  expect(observed.state).toBe(state);
}

test("a delayed read-through cannot replace the deletion tombstone or hide its distinct reader result", async () => {
  const { context, access } = accessRuntime(scope);
  await scope.subjectAccessBootstrap.seedMany([{ subjectIdentifier: subject, state: "enabled" }], new Date());
  const reader = createDocumentFactsReader({ db: pg.db, cache: scope.firstCache });
  const missing = await reader.read(subject);
  expect(missing).toEqual({ kind: "missing" });
  await context.record([{ kind: "user", userId: 1 }]);
  await context.drain();
  const full = await reader.read(subject);
  expect(full.kind).toBe("document");

  // Drop only the pre-deletion cache to start a real PostgreSQL read-through.
  await scope.clearPublishedUserDocumentRecord(subject);
  const loaded = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delayedReader = createDocumentFactsReader({
    db: pg.db,
    cache: {
      read: scope.firstCache.read,
      async publish(record) {
        loaded.resolve();
        await release.promise;
        return await scope.firstCache.publish(record);
      },
    },
  });
  const delayed = delayedReader.read(subject);
  try {
    await Promise.race([
      loaded.promise,
      delayed.then(() => {
        throw new Error("Expected a pending PostgreSQL read-through publication");
      }),
    ]);
    await commitDeletion(context, scope);
    await context.drain();
  } finally {
    release.resolve();
    await delayed;
  }
  await settleBarrier(scope, access, "disabled");
  const tombstone = await reader.read(subject);
  const projectedFacts = await createSubjectFactsReader({ db: pg.db, cache: scope.firstCache }).read(subject);
  const cached = await scope.readPublishedUserDocumentRecord(subject);
  const [published] = await pg.db.select().from(userDocuments);
  expect(tombstone).toMatchObject({ kind: "tombstone", record: { kind: "tombstone", sourceVersion: "2" } });
  expect(projectedFacts).toBeNull();
  expect(cached).toMatchObject({ kind: "tombstone", sourceVersion: "2" });
  expect(cached).not.toHaveProperty("facts");
  expect(published).toMatchObject({ userId: 1, subjectIdentifier: subject, sourceVersion: "2", searchVisible: false });
});

test("a deleted user's committed tombstone retains failed cache work and still repairs its disabled barrier", async () => {
  let failDeletionCache = false;
  const { context, authority, access } = accessRuntime(scope, async (record) => {
    if (failDeletionCache && record.kind === "tombstone") throw new Error("RedisUnavailable");
    return await scope.firstFactsPublisher.publish(record);
  });
  await scope.subjectAccessBootstrap.seedMany([{ subjectIdentifier: subject, state: "enabled" }], new Date());
  await context.record([{ kind: "user", userId: 1 }]);
  await context.drain();
  const oldFacts = await scope.readPublishedUserDocumentRecord(subject);
  if (oldFacts?.kind !== "document") throw new Error("Expected complete initial Facts");
  await commitDeletion(context, scope);
  failDeletionCache = true;
  await context.drain();
  const [committed] = await pg.db.select().from(userDocuments);
  const [pending] = await pg.db.select().from(userDocumentRebuildStates);
  const authoritative = await authority.resolve(subject);
  const blocked = await scope.subjectAccessBarrier.read(subject);
  const failedCache = await scope.readPublishedUserDocumentRecord(subject);
  expect(committed).toMatchObject({ searchVisible: false, sourceVersion: "2" });
  expect(pending).toMatchObject({ status: "processed", postPublicationVersion: "2", postPublicationStatus: "failed" });
  expect(authoritative).toEqual({ accountState: "disabled", factsState: "not_current" });
  expect(blocked.state).toBe("blocking");
  expect(failedCache).toEqual(oldFacts);

  failDeletionCache = false;
  await scope.clearPublishedUserDocumentRecord(subject);
  const readThrough = await createDocumentFactsReader({ db: pg.db, cache: scope.firstCache }).read(subject);
  const [unacknowledged] = await pg.db.select().from(userDocumentRebuildStates);
  const notRestoredByCache = await scope.subjectAccessBarrier.read(subject);
  expect(readThrough).toMatchObject({ kind: "tombstone", record: { sourceVersion: "2" } });
  expect(unacknowledged?.postPublicationStatus).toBe("failed");
  expect(notRestoredByCache.state).toBe("blocking");
  const repaired = await context.processor.repairFailedOrStale({ staleBefore: observedAt, limit: 10 });
  await settleBarrier(scope, access, "disabled");
  const delayed = await scope.secondFactsPublisher.publish(oldFacts);
  const cached = await scope.readPublishedUserDocumentRecord(subject);
  const [finished] = await pg.db.select().from(userDocumentRebuildStates);
  expect(repaired).toMatchObject({ failed: 0, postPublication: { completed: 1 } });
  expect(delayed.status).toBe("retained-newer");
  expect(cached).toMatchObject({ kind: "tombstone", sourceVersion: "2" });
  expect(cached).not.toHaveProperty("facts");
  expect(finished?.postPublicationStatus).toBe("processed");
});

test.each([UserStatus.Pause, UserStatus.Disable])(
  "a non-deleted %s account retains full directory/Facts while access stays disabled",
  async (status) => {
    const { context, access, authority } = accessRuntime(scope);
    await scope.subjectAccessBootstrap.seedMany([{ subjectIdentifier: subject, state: "enabled" }], new Date());
    const blocking = await scope.subjectAccessBarrier.beginBlocking(subject);
    await context.uow.transaction(async (tx) => {
      await tx.db.update(users).set({ status }).where(eq(users.id, 1));
      await tx.invalidation.recordChanges([{ kind: "user", userId: 1 }]);
    });
    await scope.subjectAccessBarrier.prepareRepair(blocking, "disabled");
    await context.drain();
    await settleBarrier(scope, access, "disabled");
    const detail = await createInternalUserDocumentQueryService({
      documentRepository: createInternalUserDocumentQueryRepository(pg.db),
    }).getDetailByUsername("first", "internal");
    const facts = await createDocumentFactsReader({ db: pg.db, cache: scope.firstCache }).read(subject);
    const resolved = await authority.resolve(subject);
    expect(detail.status).toBe(status);
    expect(facts).toMatchObject({ kind: "document", facts: { profile: { username: "first" }, employments: [] } });
    expect(resolved).toEqual({ accountState: "disabled", factsState: "not_current" });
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
    const [stored] = await pg.db.select().from(userDocuments);
    const [state] = await pg.db.select().from(userDocumentRebuildStates);
    const facts = await scope.readPublishedUserDocumentRecord(subject);
    expect(stored).toMatchObject({ schemaVersion: 2, sourceVersion: expectedVersion, searchVisible: true });
    expect(state).toMatchObject({ version: expectedVersion, status: "processed", postPublicationStatus: "processed" });
    expect(facts).toMatchObject({ kind: "document", sourceVersion: expectedVersion });
  },
);

test("an equal-version cache tombstone cannot acknowledge full PG Facts or unblock an enabled account", async () => {
  const { context, authority, access } = accessRuntime(scope);
  await scope.subjectAccessBootstrap.seedMany([{ subjectIdentifier: subject, state: "enabled" }], new Date());
  await context.record([{ kind: "user", userId: 1 }]);
  await context.drain();
  const cached = await scope.readPublishedUserDocumentRecord(subject);
  if (cached?.kind !== "document") throw new Error("Expected complete initial Facts");
  await scope.secondFactsPublisher.publish({
    userId: cached.userId,
    subjectIdentifier: cached.subjectIdentifier,
    schemaVersion: cached.schemaVersion,
    sourceVersion: cached.sourceVersion,
    publishedAt: cached.publishedAt,
    kind: "tombstone",
  });
  const enabling = await scope.subjectAccessBarrier.beginBlocking(subject);
  await scope.subjectAccessBarrier.prepareRepair(enabling, "enabled");
  await pg.db.update(userDocumentRebuildStates).set({ postPublicationStatus: "pending" });
  const repair = await context.processor.repairFailedOrStale({ staleBefore: observedAt, limit: 10 });
  const resolved = await authority.resolve(subject);
  const attempted = await access.repairSubject(subject);
  const blocked = await scope.subjectAccessBarrier.read(subject);
  const [pending] = await pg.db.select().from(userDocumentRebuildStates);
  expect(repair).toMatchObject({ failed: 1, postPublication: { completed: 0, failed: 1 } });
  expect(resolved).toEqual({ accountState: "enabled", factsState: "not_current" });
  expect(attempted.status).toBe("deferred");
  expect(blocked.state).toBe("blocking");
  expect(pending?.postPublicationStatus).toBe("failed");

  await context.processor.backfillAllUsers();
  await context.drain();
  await settleBarrier(scope, access, "enabled");
  const current = await scope.readPublishedUserDocumentRecord(subject);
  expect(current).toMatchObject({ kind: "document", sourceVersion: "2" });
});

test.each(["cache", "access"])(
  "processed PostgreSQL work retains and repairs its failed %s publication",
  async (stage) => {
    let fail = false;
    const context = runtime(scope, {
      async publish(record) {
        if (fail && stage === "cache") {
          fail = false;
          throw new Error("RedisUnavailable");
        }
        return await scope.firstFactsPublisher.publish(record);
      },
      repair: {
        async repairSubject() {
          if (fail && stage === "access") {
            fail = false;
            return { status: "failed" };
          }
          return { status: "stable" };
        },
      },
    });
    await context.record([{ kind: "user", userId: 1 }]);
    await context.drain();
    const oldCache = await scope.readPublishedUserDocumentRecord(subject);
    await context.uow.transaction(async (tx) => {
      await tx.db.update(users).set({ name: "Current" }).where(eq(users.id, 1));
      await tx.invalidation.recordChanges([{ kind: "user", userId: 1 }]);
    });
    fail = true;
    await context.drain();
    const [committed] = await pg.db.select().from(userDocumentRebuildStates);
    const cachedBeforeRepair = await scope.readPublishedUserDocumentRecord(subject);
    expect(committed).toMatchObject({
      version: "2",
      status: "processed",
      postPublicationVersion: "2",
      postPublicationStatus: "failed",
    });
    expect(cachedBeforeRepair?.sourceVersion).toBe(stage === "cache" ? "1" : "2");
    const repair = await context.processor.repairFailedOrStale({ staleBefore: observedAt, limit: 10 });
    const cached = await scope.readPublishedUserDocumentRecord(subject);
    const [finished] = await pg.db.select().from(userDocumentRebuildStates);
    expect(repair).toMatchObject({ postPublication: { selected: 1, completed: 1, failed: 0 } });
    expect(cached).toMatchObject({ sourceVersion: "2", facts: { profile: { name: "Current" } } });
    expect(finished).toMatchObject({ version: "2", postPublicationStatus: "processed" });
    const late = await scope.firstFactsPublisher.publish(oldCache!);
    const retained = await scope.readPublishedUserDocumentRecord(subject);
    expect(late.status).toBe("retained-newer");
    expect(retained?.sourceVersion).toBe("2");
  },
);

test("publication of a new version resets its exhausted post-publication budget", async () => {
  const context = runtime(scope);
  await context.record([{ kind: "user", userId: 1 }]);
  await context.drain();
  await pg.db.update(userDocumentRebuildStates).set({ postPublicationStatus: "failed", postPublicationAttempts: 5 });
  const exhausted = await context.processor.repairFailedOrStale({ staleBefore: observedAt, limit: 1 });
  expect(exhausted).toMatchObject({ exhausted: 1, postPublication: { selected: 0, exhausted: 1 } });
  await context.record([{ kind: "user", userId: 1 }]);
  await context.drain();
  const [state] = await pg.db.select().from(userDocumentRebuildStates);
  expect(state).toMatchObject({
    version: "2",
    postPublicationVersion: "2",
    postPublicationStatus: "processed",
    postPublicationAttempts: 1,
  });
  const record = await scope.readPublishedUserDocumentRecord(subject);
  expect(record?.sourceVersion).toBe("2");
});

test("a late failed post-publication owner cannot erase a recovered completion of the same version", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const context = runtime(scope, {
    async publish(record) {
      if (++calls === 1) {
        entered.resolve();
        await release.promise;
        throw new Error("LateOwnerFailure");
      }
      return await scope.firstFactsPublisher.publish(record);
    },
  });
  await context.record([{ kind: "user", userId: 1 }]);
  const original = context.drain();
  try {
    await entered.promise;
    const report = await context.processor.repairFailedOrStale({
      staleBefore: new Date(observedAt.getTime() + 1),
      limit: 10,
    });
    expect(report).toMatchObject({ failed: 0, postPublication: { completed: 1, failed: 0 } });
  } finally {
    release.resolve();
    await original;
  }
  const [state] = await pg.db.select().from(userDocumentRebuildStates);
  const cached = await scope.readPublishedUserDocumentRecord(subject);
  expect(state).toMatchObject({
    status: "processed",
    postPublicationStatus: "processed",
    postPublicationToken: null,
    postPublicationAttempts: 2,
    postPublicationError: null,
  });
  expect(cached?.sourceVersion).toBe(state?.version);
});

test("a retained newer Redis publication cannot acknowledge an older PG obligation or restore access", async () => {
  const context = runtime(scope);
  await context.record([{ kind: "user", userId: 1 }]);
  await context.drain();
  const record = await scope.readPublishedUserDocumentRecord(subject);
  if (!record) throw new Error("Missing initial publication");
  await scope.firstFactsPublisher.publish({ ...record, sourceVersion: "10" });
  await pg.db.update(userDocumentRebuildStates).set({ postPublicationStatus: "pending" });
  const report = await context.processor.repairFailedOrStale({ staleBefore: observedAt, limit: 10 });
  const authority = createSubjectAccessAuthorityRepository({
    db: pg.db,
    subjectFactsPublisher: scope.firstFactsPublisher,
  });
  const resolved = await authority.resolve(subject);
  const cached = await scope.readPublishedUserDocumentRecord(subject);
  const [state] = await pg.db.select().from(userDocumentRebuildStates);
  expect(report).toMatchObject({ failed: 1, postPublication: { selected: 1, completed: 0, failed: 1 } });
  expect(resolved).toEqual({ accountState: "enabled", factsState: "not_current" });
  expect(cached?.sourceVersion).toBe("10");
  expect(state).toMatchObject({ status: "processed", postPublicationVersion: "1", postPublicationStatus: "failed" });
});

test("an Enable source commit cannot restore access before its direct Outbox is expanded and published", async () => {
  const { context, access, authority } = accessRuntime(scope);
  await scope.subjectAccessBootstrap.seedMany([{ subjectIdentifier: subject, state: "enabled" }], new Date());
  await context.record([{ kind: "user", userId: 1 }]);
  await context.drain();
  await pg.db
    .insert(userDocumentOutboxEntries)
    .values({ id: randomUUID(), source: { change: { kind: "user", userId: 999 } } });
  const unrelated = await authority.resolve(subject);
  expect(unrelated).toEqual({ accountState: "enabled", factsState: "current" });
  const disable = await scope.subjectAccessBarrier.beginBlocking(subject);
  await pg.db.update(users).set({ status: UserStatus.Disable }).where(eq(users.id, 1));
  await scope.subjectAccessBarrier.prepareRepair(disable, "disabled");
  await scope.subjectAccessBarrier.finalize(disable, "disabled");
  const enabling = await scope.subjectAccessBarrier.beginBlocking(subject);
  await context.uow.transaction(async (tx) => {
    await tx.db.update(users).set({ status: UserStatus.Enable }).where(eq(users.id, 1));
    await tx.invalidation.recordChanges([{ kind: "user", userId: 1 }]);
  });
  await scope.subjectAccessBarrier.prepareRepair(enabling, "enabled");
  const before = await authority.resolve(subject);
  const attempted = await access.repairSubject(subject);
  const barrierBefore = await scope.subjectAccessBarrier.read(subject);
  expect(before).toEqual({ accountState: "enabled", factsState: "not_current" });
  expect(attempted.status).toBe("deferred");
  expect(barrierBefore.state).toBe("blocking");
  await context.drain();
  await settleBarrier(scope, access, "enabled");
  const cached = await scope.readPublishedUserDocumentRecord(subject);
  expect(cached?.sourceVersion).toBe("2");
});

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
  const [first] = await pg.db.select().from(userDocumentRebuildStates);
  for (const entry of pending) await context.processor.processOutbox({ outboxId: entry.id });
  await context.drain();
  const [replayed] = await pg.db.select().from(userDocumentRebuildStates);
  expect(first).toMatchObject({ userId: 1, version: "2", status: "processed" });
  expect(replayed?.version).toBe(first?.version);
  const cached = await scope.readPublishedUserDocumentRecord(subject);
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
    change: { kind: "organization-responsibility-type", typeCodes: [OrganizationResponsibilityTypeCode.Head] },
    userIds: [2],
  },
  {
    label: "organization and cross-tree holder",
    change: { kind: "organization", organizationId: 10 },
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

test("each source change advances only its affected users through both publication stages", async () => {
  await seedAssociations();
  const context = runtime(scope);
  const versions = new Map<number, number>();
  const readWork = () => pg.db.select().from(userDocumentRebuildStates).orderBy(userDocumentRebuildStates.userId);

  for (const { label, change, userIds } of sources) {
    if (change.kind === "role-assignment") await pg.db.delete(roleAssignments);
    const before = await readWork();
    await context.record([change]);
    expect(await readWork(), label).toEqual(before);

    await context.drain();
    for (const userId of userIds) versions.set(userId, (versions.get(userId) ?? 0) + 1);
    const work = await readWork();
    expect(work, label).toMatchObject(
      [...versions.entries()]
        .sort(([left], [right]) => left - right)
        .map(([userId, version]) => ({
          userId,
          version: String(version),
          status: "processed",
          postPublicationStatus: "processed",
        })),
    );
    for (const userId of userIds) {
      const cached = await scope.readPublishedUserDocumentRecord(userId === 1 ? subject : secondSubject);
      expect(cached?.sourceVersion, label).toBe(String(versions.get(userId)));
    }
  }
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
  const states = await pg.db.select().from(userDocumentRebuildStates);
  expect(entry).toMatchObject({ status: "processed", rebuildRequests: [] });
  expect(states).toEqual([]);
});

test("source rollback leaves neither Outbox nor rebuild obligations", async () => {
  const context = runtime(scope);
  let failure: unknown;
  try {
    await context.uow.transaction(async (tx) => {
      await tx.invalidation.recordChanges([{ kind: "user", userId: 1 }]);
      throw new Error("SourceRejected");
    });
  } catch (error) {
    failure = error;
  }
  const entries = await pg.db.select().from(userDocumentOutboxEntries);
  const rebuilds = await pg.db.select().from(userDocumentRebuildStates);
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
    typeCode: OrganizationResponsibilityTypeCode.Head,
    status: OrganizationResponsibilityAssignmentStatus.Enable,
    startTime: new Date("2026-01-01T00:00:00Z"),
  });
  const client = await seedClient(pg.db, { id: 10, clientCode: "CLIENT" });
  await seedRole(pg.db, { id: 10, clientId: client.id, roleCode: "ROLE" });
  await pg.db.insert(roleAssignments).values([
    { roleId: 10, targetType: RoleAssignmentTargetType.Employment, targetId: 100 },
    { roleId: 10, targetType: RoleAssignmentTargetType.Position, targetId: 10 },
    { roleId: 10, targetType: RoleAssignmentTargetType.Organization, targetId: 10, includeDescendants: true },
  ]);
}

test("formal post-publication failure logs retain recovery identity without serializing cache commands", async () => {
  const logs: unknown[] = [];
  const canary = "SUBJECT_FACTS_MUST_NOT_REACH_LOGS";
  const context = runtime(scope, {
    logger: {
      warn(data, message) {
        logs.push({ data, message });
      },
    },
    publish: async (record) => {
      throw Object.assign(new Error(canary), {
        name: "ReplyError",
        command: { name: "eval", args: [JSON.stringify(record), canary] },
      });
    },
  });
  await context.record([{ kind: "user", userId: 1 }]);
  await context.drain();
  const [state] = await pg.db.select().from(userDocumentRebuildStates);
  expect(state).toMatchObject({
    status: "processed",
    postPublicationStatus: "failed",
    postPublicationError: "ReplyError",
  });
  expect(logs).toContainEqual({
    data: { userId: 1, version: "1", errorType: "ReplyError" },
    message: "User Document post-publication remains pending",
  });
  const serialized = JSON.stringify(logs);
  expect(serialized).not.toContain(canary);
  expect(serialized).not.toContain("command");
  expect(serialized).not.toContain("args");
});

test("User Document row, processed state and pending external obligation roll back atomically before retry", async () => {
  const context = runtime(scope);
  await context.record([{ kind: "user", userId: 1 }]);
  await context.drain();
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
  await pg.sql.unsafe(
    `CREATE FUNCTION reject_pending_publication() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.version=2 AND NEW.post_publication_status='pending' THEN RAISE EXCEPTION 'ControlledPublicationFailure'; END IF; RETURN NEW; END $$`,
  );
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
  const [stored] = await pg.db.select().from(userDocuments),
    [state] = await pg.db.select().from(userDocumentRebuildStates);
  const cached = await scope.readPublishedUserDocumentRecord(subject);
  expect(failure).toBeInstanceOf(Error);
  expect(stored).toMatchObject({ sourceVersion: "1", name: "First" });
  expect(state).toMatchObject({
    version: "2",
    status: "failed",
    postPublicationVersion: "1",
    postPublicationStatus: "processed",
  });
  expect(cached?.sourceVersion).toBe("1");
  const result = await context.processor.process(rebuild.payload),
    [retried] = await pg.db.select().from(userDocuments),
    [completed] = await pg.db.select().from(userDocumentRebuildStates);
  expect(result.status).toBe("rebuilt");
  expect(retried).toMatchObject({ sourceVersion: "2", name: "Retry source" });
  expect(completed).toMatchObject({
    status: "processed",
    postPublicationVersion: "2",
    postPublicationStatus: "processed",
  });
});
