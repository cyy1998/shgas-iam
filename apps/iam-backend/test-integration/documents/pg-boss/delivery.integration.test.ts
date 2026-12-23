import { expect, test } from "bun:test";
import { createApplicationAdmissionEvaluator } from "@backend/documents/core/user/admission";
import { createCurrentUserDocumentPostgresReadiness } from "@backend/documents/core/user/maintenance";
import { createDocumentFactsReader } from "@backend/documents/core/user/subject-facts";
import {
  clearDocumentJobs,
  createDocumentSource,
  documentDeadLetter,
  documentQueues,
  migrateDocumentQueues,
  startDocumentQueue,
} from "@backend/documents/jobs";
import { createUserDocumentRecorder } from "@backend/documents/jobs/documents/user";
import { documentChecks } from "@backend/documents/jobs/options";
import { createDocumentConsumer } from "@backend/documents/jobs/worker";
import { createSourceUnitOfWork } from "@backend/platform/db";
import { runDatabaseMigrations } from "@backend/platform/db/migrate";
import { users } from "@backend/platform/db/schema/public";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { captureRejection } from "@iam/test-support/assertions";
import { eq } from "drizzle-orm";
import { drainDocuments, getDocumentQueue } from "../../support/document-queue";

const get = useDrizzlePostgresTestHarness({ client: { onnotice() {} } });
const clock = { nowDate: () => new Date() };
const cache = { invalidate: async () => {} };
const logger = { error() {}, warn() {} };

test("all queues give pending jobs ten years and retain completed jobs separately, including after retry", async () => {
  const { db, sql } = get();
  const boss = await getDocumentQueue(db);
  const names = [
    documentDeadLetter,
    ...Object.values(documentChecks),
    ...Object.values(documentQueues).flatMap((q) => [q.expand, q.rebuild]),
  ];
  for (const name of names) {
    const id = await boss.send(name, { test: true }, { retryDelay: 0, retryBackoff: false });
    expect(id).toBeTruthy();
    const [job] = await boss.fetch(name, { includeMetadata: true });
    if (!job) throw new Error("Job missing");
    expect(job.keepUntil.getTime() - job.startAfter.getTime()).toBe(315360000000);
    expect(job.deleteAfterSeconds).toBe(604800);
    if (name !== documentDeadLetter) {
      expect(job.expireInSeconds).toBe(900);
      expect(job.heartbeatSeconds).toBe(name.endsWith("-expand") ? null : 30);
    }
    expect((await boss.fail(name, job)).affected).toBe(1);
    const [retry] = await boss.findJobs(name, { id: job.id });
    if (!retry) throw new Error("Missing retry record");
    expect(retry.state).toBe("retry");
    expect(retry.keepUntil.getTime() - retry.startAfter.getTime()).toBe(315360000000);
  }
  const [tables] = await sql`select count(*)::int as n from pg_tables where schemaname='public'
     and tablename in ('user_document_outbox','user_document_rebuild_state','organization_document_outbox','organization_document_rebuild_state')`;
  expect(tables?.n).toBe(0);
});

test("migration restores retention and removes expansion heartbeats so the same API can recover", async () => {
  const { db, databaseUrl } = get();
  const boss = await getDocumentQueue(db);
  const source = createDocumentSource(db, logger);
  const name = documentQueues.user.expand;
  const migrate = () =>
    runDatabaseMigrations(
      {
        databaseUrl,
        migrationsFolder: new URL("../../../src/platform/db/migrations/", import.meta.url).pathname,
      },
      migrateDocumentQueues,
    );
  try {
    await boss.updateQueue(name, { retentionSeconds: 60 });
    expect(String(await captureRejection(source.verifyDatabase()))).toContain(name);
    await boss.updateQueue(name, { retentionSeconds: 315360000, heartbeatSeconds: 30 });
    expect(String(await captureRejection(source.verifyDatabase()))).toContain(name);
    await migrate();
    await source.verifyDatabase();
    await source.uow.transaction((tx) =>
      createUserDocumentRecorder({ boss: source.boss, clock })(tx, [{ kind: "position", positionId: 1 }]),
    );
    const [job] = await boss.findJobs(name);
    expect(job?.data).toMatchObject({ change: { kind: "position", positionId: 1 } });
    expect(job?.heartbeatSeconds).toBeNull();
  } finally {
    await source.close();
    await boss.updateQueue(name, { retentionSeconds: 315360000, heartbeatSeconds: null });
  }
  expect(String(await captureRejection(source.verifyDatabase()))).toContain("closed");
});

test("direct source registration rolls back with a rejected job, then publishes an invisible placeholder and a tombstone", async () => {
  const { db, sql } = get();
  const boss = await getDocumentQueue(db);
  const record = createUserDocumentRecorder({ boss, clock });
  const uow = createSourceUnitOfWork(db, logger);
  const create = () =>
    uow.transaction(async (tx) => {
      const [row] = await tx.db.insert(users).values({ username: "ada", name: "Ada" }).returning();
      if (!row) throw new Error("User not created");
      await record(tx, [{ kind: "user", userId: row.id }]);
      return row;
    });
  await sql`create function reject_work() returns trigger language plpgsql as $$ begin return null; end $$`;
  await sql`create trigger reject_work before insert on pgboss.job for each row execute function reject_work()`;
  expect(String(await captureRejection(create()))).toContain("Incomplete enqueue");
  expect(await sql`select id from "user"`).toHaveLength(0);
  expect(await sql`select user_id from user_document`).toHaveLength(0);
  await sql`drop trigger reject_work on pgboss.job`;
  const user = await create();
  const read = () =>
    createDocumentFactsReader({ db, cache: { read: async () => null, write: async () => {} } }).read(
      user.subjectIdentifier,
    );
  const admit = () =>
    createApplicationAdmissionEvaluator(db).evaluate({
      subjectIdentifier: user.subjectIdentifier,
      clientCode: "alpha",
      filter: { field: "username", op: "eq", value: "ada" },
    });
  expect((await read()).kind).toBe("missing");
  expect(await admit()).toBe("unavailable");
  expect(await boss.findJobs(documentQueues.user.expand)).toHaveLength(0);
  await drainDocuments(db, "user");
  expect((await read()).kind).toBe("document");
  expect(await admit()).toBe("match");
  await uow.transaction(async (tx) => {
    await tx.db.update(users).set({ isDelete: true }).where(eq(users.id, user.id));
    await record(tx, [{ kind: "user", userId: user.id }]);
  });
  expect((await read()).kind).toBe("document");
  await drainDocuments(db, "user");
  expect((await read()).kind).toBe("tombstone");
  expect(await admit()).toBe("unavailable");
  const [row] = await sql`select source_version,requested_version,dirty_at,search_visible from user_document`;
  expect(row).toEqual({ source_version: "2", requested_version: "2", dirty_at: null, search_visible: false });
});

test("expansion, child jobs and completion are atomic even when the child insert fails", async () => {
  const { db, sql } = get();
  const boss = await getDocumentQueue(db);
  const user = await seedUser(db);
  const consumer = createDocumentConsumer({ db, boss, clock, logger }, "user", cache, 100);
  const name = documentQueues.user.expand;
  await boss.send(name, { change: { kind: "user", userId: user.id }, requestId: "request-a" });
  const [job] = await boss.fetch(name);
  if (!job) throw new Error("Job missing");
  await sql`create function reject_child() returns trigger language plpgsql as $$ begin return null; end $$`;
  await sql`create trigger reject_child before insert on pgboss.job for each row execute function reject_child()`;
  expect(String(await captureRejection(consumer.expand(job)))).toContain("Incomplete enqueue");
  expect((await boss.findJobs(name, { id: job.id }))[0]?.state).toBe("active");
  expect(await sql`select * from user_document`).toHaveLength(0);
  await sql`drop trigger reject_child on pgboss.job`;
  await consumer.expand(job);
  expect(String(await captureRejection(consumer.expand(job)))).toContain("no longer active");
  const children = await boss.findJobs(documentQueues.user.rebuild);
  expect(children).toHaveLength(1);
  expect(children[0]?.data).toEqual({ targetId: user.id, version: "1", requestId: "request-a" });
});

test("a reclaimed job fences its previous attempt and replay after a committed publication is a no-op", async () => {
  const { db, sql } = get();
  const boss = await getDocumentQueue(db);
  const user = await seedUser(db);
  await createSourceUnitOfWork(db, logger).transaction((tx) =>
    createUserDocumentRecorder({ boss, clock })(tx, [{ kind: "user", userId: user.id }]),
  );
  const name = documentQueues.user.rebuild;
  const [old] = await boss.fetch(name);
  if (!old) throw new Error("Job missing");
  const supervisor = await startDocumentQueue({ databaseUrl: get().databaseUrl, logger });
  try {
    await sql`UPDATE pgboss.job SET heartbeat_on=now()-interval '5 minutes' WHERE id=${old.id}`;
    await sql`UPDATE pgboss.queue SET monitor_on=NULL,monitor_claim_on=NULL WHERE name=${name}`;
    await supervisor.supervise(name);
    const [expired] = await boss.findJobs(name, { id: old.id });
    expect(expired?.state).toBe("retry");
  } finally {
    await supervisor.stop();
  }
  await sql`update pgboss.job set start_after=now()-interval '1 second' where id=${old.id}`;
  const [current] = await boss.fetch(name);
  if (!current) throw new Error("No retry");
  expect(current.retryCount).toBe(old.retryCount + 1);
  const consumer = createDocumentConsumer({ db, boss, clock, logger }, "user", cache, 100);
  const stale = await consumer.rebuild([old]);
  expect(stale.results[0]?.status).toBe("failed");
  expect((await sql`select source_version from user_document`)[0]?.source_version).toBeNull();
  expect((await consumer.rebuild([current])).published).toEqual([user.id]);
  expect((await consumer.rebuild([current])).published).toEqual([]);
  expect((await boss.complete(name, current)).affected).toBe(1);
  const report = await createCurrentUserDocumentPostgresReadiness({ db, clock, config: { buildBatchSize: 10 } }).verify(
    { batchSize: 10 },
  );
  expect(report.status).toBe("passed");
});

test("an unregistered future version fails independently of a healthy batch peer", async () => {
  const { db, sql } = get();
  const boss = await getDocumentQueue(db);
  const one = await seedUser(db);
  const two = await seedUser(db);
  const recorder = createUserDocumentRecorder({ boss, clock });
  await createSourceUnitOfWork(db, logger).transaction((tx) => recorder(tx, [{ kind: "user", userId: one.id }]));
  const queue = documentQueues.user.rebuild;
  const unknown = await boss.send(queue, { targetId: two.id, version: "2" });
  const jobs = await boss.fetch(queue, { batchSize: 2 });
  expect(jobs).toHaveLength(2);
  const consumer = createDocumentConsumer({ db, boss, clock, logger }, "user", cache, 100);
  const result = await consumer.rebuild(jobs);
  expect(result.published).toEqual([one.id]);
  expect(result.results.find((job) => job.id === unknown)?.status).toBe("failed");
  expect((await sql`select user_id from user_document where source_version is not null`).map((r) => r.user_id)).toEqual(
    [one.id],
  );
});

test("a real dead letter inherits ten years of retention and reset leaves foreign queue jobs intact", async () => {
  const { db } = get();
  const boss = await getDocumentQueue(db);
  const name = documentQueues.user.expand;
  await boss.send(name, { change: { kind: "position", positionId: 123 } }, { retryLimit: 0, retentionSeconds: 1 });
  const [job] = await boss.fetch(name);
  if (!job) throw new Error("Expansion not enqueued");
  await boss.fail(name, job);
  const [dead] = await boss.findJobs(documentDeadLetter);
  if (!dead) throw new Error("No dead letter");
  expect(dead.sourceName).toBe(name);
  expect(dead.keepUntil.getTime() - dead.startAfter.getTime()).toBe(315360000000);
  await db.$client`select pgboss.create_queue('unrelated', '{"policy":"standard"}'::jsonb)`;
  const marker = await boss.send("unrelated", { task: "other" });
  if (!marker) throw new Error("Other queue job not created");
  await db.transaction(clearDocumentJobs);
  expect(await boss.findJobs(documentDeadLetter)).toHaveLength(0);
  expect(await boss.findJobs(name)).toHaveLength(0);
  expect((await boss.findJobs("unrelated")).map((item) => item.id)).toEqual([marker]);
});

test("lost and aborted attempts leave healthy peers in the same batch publishable", async () => {
  const { db } = get();
  const boss = await getDocumentQueue(db);
  const users = [await seedUser(db), await seedUser(db), await seedUser(db)];
  const recorder = createUserDocumentRecorder({ boss, clock });
  await createSourceUnitOfWork(db, logger).transaction((tx) =>
    recorder(
      tx,
      users.map(({ id }) => ({ kind: "user", userId: id })),
    ),
  );
  const name = documentQueues.user.rebuild;
  const [aborted, lost, healthy] = await boss.fetch<{ targetId: number }>(name, { batchSize: 3 });
  if (!aborted || !lost || !healthy) throw new Error("Expected three rebuilds");
  expect((await boss.fail(name, lost)).affected).toBe(1);
  const consumer = createDocumentConsumer({ db, boss, clock, logger }, "user", cache, 100);
  const result = await consumer.rebuild([{ ...aborted, signal: AbortSignal.abort() }, lost, healthy]);
  expect(result.published).toEqual([healthy.data.targetId]);
  expect(result.results.map(({ status }) => status)).toEqual(["failed", "failed", "completed"]);
  expect((await consumer.rebuild([aborted])).published).toEqual([aborted.data.targetId]);
});
