import assert from "node:assert/strict";
import { persistOrganizationDocumentChanges } from "@backend/documents/core/organization/producer/source-changes";
import { createOrganizationDocumentQuery } from "@backend/documents/core/organization/query/organization-document-query";
import {
  createOrganizationDocumentProcessor,
  createOrganizationDocumentVerifier,
} from "@backend/documents/core/organization/worker";
import { persistUserDocumentSources } from "@backend/documents/core/user/invalidation/user-document-invalidation";
import { createUserLoginQuery } from "@backend/documents/core/user/login-query";
import { createInternalUserDocumentQuery } from "@backend/documents/core/user/query/internal-user-query";
import { createDocumentFactsReader, createSubjectFactsRedisCache } from "@backend/documents/core/user/subject-facts";
import {
  createCurrentUserDocumentPostgresReadiness,
  createCurrentUserDocumentProjectionBundle,
  createUserDocumentUpdateProcessor,
} from "@backend/documents/core/user/worker";
import { createOrganizationDocumentWorkerModule } from "@backend/documents/jobs/documents/organization/worker-module";
import { createOrganizationDocumentJobProducer } from "@backend/documents/jobs/documents/organization/write-resources";
import { createUserDocumentWorkerModule } from "@backend/documents/jobs/documents/user/worker-module";
import { createUserDocumentJobProducer } from "@backend/documents/jobs/documents/user/write-resources";
import { createDrizzle } from "@backend/platform/db/database";
import { sql as query } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import Redis from "ioredis";
import { fromDrizzle, PgBoss } from "pg-boss";
import postgres from "postgres";

const [mode, pgPort, redisPort] = process.argv.slice(2);
assert([pgPort, redisPort].every((port) => Number.isInteger(Number(port)) && Number(port) > 0));
assert(["bull", "boss", "two", "zero"].includes(mode));
const merged = mode === "zero";
const noOutbox = merged || mode === "two";
const connection = {
  host: "127.0.0.1",
  port: Number(pgPort),
  user: "postgres",
  database: `probe_${mode}`,
  max: 6,
};
if (process.argv[5]) {
  const child = new PgBoss({ ...connection, migrate: false, supervise: false, schedule: false });
  await child.start();
  const [abandoned] = await child.fetch(process.argv[5]);
  assert(abandoned);
  console.log(JSON.stringify(abandoned));
  process.exit(0);
}
const sql = postgres({ ...connection, onnotice() {} });
const db = createDrizzle(sql);
const redis = { host: "127.0.0.1", port: Number(redisPort), db: 0 };
const cache = new Redis(redis);
const clock = { nowDate: () => new Date() };
const errors = [];
const logger = {
  info() {},
  warn() {},
  error(fields, msg) {
    errors.push(msg);
    console.error(msg, fields);
  },
};
const config = { concurrency: 2, rebuildBatchSize: 100, backfillBatchSize: 500 };
const opts = { db, redis, clock, logger, config, subjectFactsRedis: cache };
const kinds = ["user", "organization"];
const modules =
  mode === "bull" ? [createUserDocumentWorkerModule(opts), createOrganizationDocumentWorkerModule(opts)] : [];
const noWake = async () => {
  throw Error("unexpected legacy queue call");
};
const quiet = { enqueueOutboxEntries: noWake, enqueueRebuildJobs: noWake, enqueueRebuilds: noWake };
const producers = modules.length
  ? [createUserDocumentJobProducer(modules[0].queue), createOrganizationDocumentJobProducer(modules[1].queue)]
  : [quiet, quiet];
const processors = [
  createUserDocumentUpdateProcessor({
    db,
    clock,
    batchSize: 100,
    projection: createCurrentUserDocumentProjectionBundle(),
    subjectFactsCache: createSubjectFactsRedisCache(cache),
    jobProducer: producers[0],
  }),
  createOrganizationDocumentProcessor({ db, clock, jobProducer: producers[1] }),
];
async function verifyDocuments() {
  return Promise.all([
    createCurrentUserDocumentPostgresReadiness({ db, clock, config: { buildBatchSize: 100 } }).verify({
      batchSize: 100,
    }),
    createOrganizationDocumentVerifier({ db, clock }).verify(),
  ]);
}
async function check(deleted) {
  const reports = await verifyDocuments();
  for (const report of reports) assert.equal(report.status, "passed", JSON.stringify(report));
  const versions = [];
  for (const kind of kinds) {
    const key = sql(`${kind}_id`);
    const rows = merged
      ? await sql`select source_version, search_visible, requested_version as version from ${sql(`${kind}_document`)} where ${key}=2`
      : await sql`select source_version, search_visible,version from ${sql(`${kind}_document`)} join ${sql(`${kind}_document_rebuild_state`)} using (${key}) where ${key}=2`;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source_version, rows[0].version);
    assert.equal(rows[0].search_visible, !deleted);
    versions.push(rows[0].version);
  }
  console.log(mode, { deleted, versions, verification: reports.map((r) => r.status) });
  return versions;
}
async function waitBull() {
  for (let i = 0; i < 400; i++) {
    const [u, o] = await Promise.all(
      modules.map((m) =>
        m.queue.getJobCounts("waiting", "delayed", "active", "failed", "prioritized", "waiting-children"),
      ),
    );
    if ([u, o].every((c) => Object.values(c).every((n) => !n))) {
      assert.deepEqual(errors, []);
      return;
    }
    await Bun.sleep(25);
  }
  throw Error("BullMQ did not drain");
}

const boss =
  mode !== "bull"
    ? new PgBoss({
        ...connection,
        useListenNotify: true,
        superviseIntervalSeconds: 1,
        monitorIntervalSeconds: 1,
        maintenanceIntervalSeconds: 1,
      })
    : null;
const queues = kinds.map((kind) => ({ expand: `${kind}-expand`, rebuild: `${kind}-rebuild` }));
const dead = "document-dead";
const workers = { pollingIntervalSeconds: 0.5, notifyPollingIntervalSeconds: 0.5, burstWhenBatchFull: true };
const queueErrors = [];
const injected = new Set();
let mixedBatch = false;
let combinedVersions = false;
async function stage(tx, name, items) {
  if (!items.length) return;
  const ids = await boss.insert(
    name,
    items.map((data) => ({ data })),
    { db: fromDrizzle(tx, query), returnId: true },
  );
  assert.equal(ids?.length, items.length);
}
async function entries(tx, i, sources) {
  if (noOutbox) return sources.map((source) => processors[i].probe.parseSource(source));
  return i === 0
    ? persistUserDocumentSources(tx, sources, new Date())
    : persistOrganizationDocumentChanges(tx, sources, new Date());
}
async function missingQueue() {
  await assert.rejects(
    db.transaction(async (tx) => {
      await tx.execute(query`update "user" set is_delete=true where id=2`);
      const data = await entries(tx, 0, [{ change: { kind: "user", userId: 2 } }]);
      await stage(tx, queues[0].expand, data);
      await stage(tx, "missing-queue", data);
    }),
    /missing-queue/i,
  );
  console.log("missing second queue rolled back business write and first job");
}
async function change(ids, deleted, { rollback = false, beforeDrain } = {}) {
  const jobs = await db.transaction(async (tx) => {
    await tx.execute(query`update "user" set is_delete=${deleted} where id=2`);
    await tx.execute(query`update organization set is_delete=${deleted} where id=2`);
    const tasks = [
      await entries(
        tx,
        0,
        ids.map((userId) => ({ change: { kind: "user", userId } })),
      ),
      await entries(
        tx,
        1,
        ids.map((organizationId) => ({ organizationId, scope: "self" })),
      ),
    ];
    if (boss) for (const [i, q] of queues.entries()) await stage(tx, q.expand, tasks[i]);
    if (rollback) throw Error("rollback");
    return tasks;
  });
  if (!boss) {
    if (ids.length === 1 && !deleted) {
      for (const p of processors)
        assert.equal(
          (await p.repairFailedOrStale({ staleBefore: new Date(Date.now() - 300000), limit: 500 })).outbox.enqueued,
          1,
        );
    } else await Promise.all(producers.map((p, i) => p.enqueueOutboxEntries(jobs[i])));
    await waitBull();
  } else {
    await beforeDrain?.();
    await idle();
  }
}
async function idle() {
  for (let i = 0; i < 120; i++) {
    const done = await db.transaction(
      async (tx) => {
        for (const q of queues)
          for (const name of Object.values(q)) {
            const jobs = await boss.findJobs(name, { db: fromDrizzle(tx, query), limit: 100 });
            if (jobs.some((j) => j.state !== "completed" && j.state !== "failed")) return false;
          }
        return true;
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    if (done) return;
    await Bun.sleep(50);
  }
  throw Error("queues did not drain");
}
async function guard(tx, name, jobs) {
  const result = await boss.touch(name, jobs, { db: fromDrizzle(tx, query) });
  if (result.affected !== jobs.length) throw Error("lost attempt");
}
const lostExpandResponses = new Set();
async function expand(i, job) {
  const core = processors[i].probe;
  const { outbox, source } = core.tables;
  await db.transaction(
    async (tx) => {
      let raw = job.data;
      if (!noOutbox) {
        const [row] = await tx.execute(
          query`select status,${source} as source from ${outbox} where id=${job.data.outboxId} for update`,
        );
        assert(row);
        if (row.status === "processed") return;
        assert.equal(row.status, "pending");
        raw = row.source;
      }
      const change = core.parseSource(raw),
        at = new Date();
      const ids = await core.expand(tx, change, at);
      if (noOutbox) {
        const { affected } = await boss.complete(job.name, job, null, { db: fromDrizzle(tx, query) });
        if (affected !== 1) throw Error("lost expand attempt");
      }
      const requests = await core.registerRebuilds(tx, ids, at, core.registerExtraColumns?.(change));
      await stage(tx, queues[i].rebuild, requests);
      if (!injected.has(job.name)) {
        injected.add(job.name);
        throw Error("rollback after child insert");
      }
      if (noOutbox) return;
      await guard(tx, job.name, [job]);
      await tx.execute(
        query`update ${outbox} set status='processed', processed_at=now(),rebuild_requests=${JSON.stringify(requests)}::text::jsonb where id=${job.data.outboxId}`,
      );
    },
    { isolationLevel: "repeatable read" },
  );
  if (noOutbox && !lostExpandResponses.has(job.name)) {
    lostExpandResponses.add(job.name);
    throw Error("lost response after atomic expansion");
  }
}
async function build(i, jobs) {
  return db.transaction(
    (tx) =>
      processors[i].probe.buildMany(
        tx,
        jobs.map((j) => j.data),
        new Date(),
      ),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
async function publish(i, jobs, results) {
  const core = processors[i].probe;
  const { rebuildState, targetId, publication } = core.tables;
  const ready = results.filter((r) => r.status === "built").map((r) => ({ ...r, rebuiltAt: new Date() }));
  const done = await db.transaction(async (tx) => {
    await guard(tx, queues[i].rebuild, jobs);
    const { eligibleIds, publishedIds } = await core.lockAndPublishMany(tx, ready);
    assert.deepEqual(publishedIds, eligibleIds);
    const published = ready.filter((r) => publishedIds.includes(r.targetId));
    if (!merged)
      for (const r of published) {
        const rows = await tx.execute(query`update ${rebuildState} set status='processed',processed_at=now()
      where ${targetId}=${r.targetId} and version=${r.version} and status='pending' returning version`);
        assert.equal(rows.length, 1);
      }
    for (const r of ready.filter((r) => !publishedIds.includes(r.targetId))) {
      const [row] = merged
        ? await tx.execute(query`select requested_version::text as version, source_version::text as published
            from ${publication.table} where ${publication.targetId}=${r.targetId}`)
        : await tx.execute(query`select ${rebuildState}.status,${rebuildState}.version,${publication.version} as published
      from ${rebuildState} left join ${publication.table} on ${publication.targetId}=${targetId}
      where ${targetId}=${r.targetId}`);
      assert(
        row &&
          (BigInt(row.version) > BigInt(r.version) ||
            (String(row.version) === r.version &&
              (merged || row.status === "processed") &&
              String(row.published) === r.version)),
      );
    }
    return published;
  });
  if (!injected.has(queues[i].rebuild)) {
    injected.add(queues[i].rebuild);
    throw Error("lost response after publication");
  }
  if (done.length) await core.invalidatePublished?.(done);
  return done.length;
}
async function startWorkers() {
  boss.on("error", (e) => {
    console.error(e);
    queueErrors.push(e.message);
  });
  await boss.start();
  await boss.createQueue(dead);
  for (const [i, q] of queues.entries()) {
    for (const name of Object.values(q))
      await boss.createQueue(name, { notify: true, deadLetter: dead, retryLimit: 2, retryDelay: 0 });
    await boss.work(q.expand, workers, ([job]) => expand(i, job));
    if (!merged) await startRebuild(i, q);
  }
}
async function startRebuild(i, q) {
  await boss.work(q.rebuild, { ...workers, batchSize: i === 0 ? 100 : 1, perJobResults: true }, async (jobs) => {
    const latest = new Map();
    for (const job of jobs) {
      const { targetId, version } = job.data;
      const current = latest.get(targetId);
      if (!current || BigInt(version) > BigInt(current.data.version)) latest.set(targetId, job);
    }
    if (latest.size < jobs.length) combinedVersions = true;
    const results = await build(i, [...latest.values()]);
    assert.equal(results.length, latest.size);
    const byId = new Map(results.map((result) => [result.targetId, result]));
    for (const [target, job] of latest) assert.equal(byId.get(target)?.version, job.data.version);
    if (results.some((r) => r.status === "failed") && results.some((r) => r.status === "built")) mixedBatch = true;
    await publish(i, jobs, results);
    return jobs.map(({ id, data }) => {
      const result = byId.get(data.targetId);
      const superseded = BigInt(result.version) > BigInt(data.version);
      return { id, status: superseded || result.status === "built" ? "completed" : "deadletter" };
    });
  });
}
async function hotUser() {
  await db.transaction(async (tx) => {
    const core = processors[0].probe;
    const [older] = await core.registerRebuilds(tx, [1], new Date());
    const [newer] = await core.registerRebuilds(tx, [1], new Date());
    await stage(tx, queues[0].rebuild, [newer, older]);
  });
  await idle();
  assert(combinedVersions);
  const [row] = await sql`select source_version from user_document where user_id=1`;
  assert.equal(row.source_version, "3");
  console.log("user 1, versions 3 and 2 in one batch, published 3");
}
async function isolation() {
  await db.transaction(async (tx) => {
    await tx.execute(query`insert into "user" (id,username,name) values (4,'u4','Four')`);
    const data = await processors[0].probe.registerRebuilds(tx, [3, 4], new Date());
    await stage(tx, queues[0].rebuild, data);
  });
  await idle();
  assert(mixedBatch);
  const deadJobs = await boss.findJobs(dead);
  assert.equal(deadJobs.length, 1);
  const [job] = deadJobs;
  assert.equal(job.data.targetId, 3);
  const [healthy] = await sql`select name from user_document where user_id=4`;
  assert.equal(healthy.name, "Four");
  await sql`insert into "user" (id,username,name) values (3,'u3','Three')`;
  const options = { ids: [job.id], sourceName: queues[0].rebuild };
  assert.equal((await boss.previewRedrive(dead, options)).total, 1);
  assert.equal(await boss.redrive(dead, options), 1);
  await idle();
  assert.equal((await boss.findJobs(dead)).length, 0);
  assert.deepEqual(await check(false), ["3", "3"]);
  console.log("bad item isolated, healthy peer published, pg-boss redrive passed");
}
async function late() {
  for (const q of queues) await boss.offWork(q.rebuild, { wait: true });
  for (const [i, q] of queues.entries()) {
    await db.transaction(async (tx) => {
      const [data] = await processors[i].probe.registerRebuilds(tx, [2], new Date());
      assert(await boss.send(q.rebuild, data, { expireInSeconds: 1, db: fromDrizzle(tx, query) }));
    });
    const child = Bun.spawnSync([process.execPath, import.meta.path, mode, pgPort, redisPort, q.rebuild], {
      timeout: 10000,
    });
    assert.equal(child.exitCode, 0, child.stderr.toString());
    const old = JSON.parse(child.stdout.toString());
    const built = await build(i, [old]);
    let fresh;
    for (let n = 0; n < 80 && !fresh; n++) {
      await Bun.sleep(100);
      [fresh] = await boss.fetch(q.rebuild);
    }
    assert(fresh, "supervisor did not recover the abandoned job");
    assert.equal(fresh.id, old.id);
    assert.equal(fresh.retryCount, old.retryCount + 1);
    await assert.rejects(publish(i, [old], built), /lost attempt/);
    await db.transaction(async (tx) => {
      await tx.execute(query`update ${query.identifier(kinds[i])} set is_delete=true where id=2`);
      await stage(tx, q.rebuild, await processors[i].probe.registerRebuilds(tx, [2], new Date()));
    });
    if (merged && i === 0) await checkReaders("document", "3");
    const [tombstone] = await boss.fetch(q.rebuild);
    assert.equal(tombstone.data.version, "5");
    assert.equal(await publish(i, [tombstone], await build(i, [tombstone])), 1);
    assert.equal((await boss.complete(q.rebuild, tombstone)).affected, 1);
    assert.equal(await publish(i, [fresh], built), 0);
    assert.equal((await boss.complete(q.rebuild, fresh)).affected, 1);
    console.log(q.rebuild, "child exited after fetch, supervisor recovered same job");
  }
  assert.deepEqual(await check(true), ["5", "5"]);
  if (merged) await checkReaders("tombstone", "5");
  console.log("old attempt rejected, older version unable to overwrite tombstones");
}
async function retention() {
  const candidate = "stately-probe";
  await boss.createQueue(candidate, { policy: "stately" });
  const key = { singletonKey: "1" };
  assert(await boss.send(candidate, { targetId: 1, version: "3" }, key));
  assert.equal(await boss.send(candidate, { targetId: 1, version: "4" }, key), null);
  const [queued] = await boss.findJobs(candidate);
  assert.equal(queued.data.version, "3");
  console.log("stately with send: duplicate suppressed, queued payload still v3");

  const name = queues[0].rebuild;
  const id = await db.transaction(async (tx) => {
    const [request] = await processors[0].probe.registerRebuilds(tx, [1], new Date());
    return boss.send(name, request, { db: fromDrizzle(tx, query), retentionSeconds: 1 });
  });
  assert(id);
  await waitForExpiry(name, [id]);
  const [row] = merged
    ? await sql`select user_id as "targetId", requested_version::text as version from user_document where dirty_at is not null`
    : await sql`select user_id as "targetId",version::text as version from user_document_rebuild_state
    where user_id=1 and status='pending'`;
  assert.deepEqual(row, { targetId: 1, version: "4" });
  const report = await createCurrentUserDocumentPostgresReadiness({
    db,
    clock,
    config: { buildBatchSize: 100 },
  }).verify({ batchSize: 100 });
  assert.equal(report.status, "failed");
  assert(
    report.failures.some((failure) => failure.code === (merged ? "unpublished-version" : "unprocessed-rebuild-state")),
  );
  await reissueUser(row, id);
  assert.deepEqual(await check(true), ["5", "5"]);
  console.log("expired queued item: verifier caught missing v4, reissued from pending version, verified");
}
async function reissueUser(row, id) {
  const name = queues[0].rebuild;
  await db.transaction(async (tx) => {
    const [current] = merged
      ? await tx.execute(query`select requested_version::text as version from user_document
          where user_id=${row.targetId} and source_version is distinct from requested_version for update`)
      : await tx.execute(
          query`select status,version::text from user_document_rebuild_state where user_id=${row.targetId} for update`,
        );
    if (!merged) assert.equal(current.status, "pending");
    assert.equal(current.version, row.version);
    assert.equal((await boss.findJobs(name, { data: row, db: fromDrizzle(tx, query) })).length, 0);
    assert.equal((await boss.findJobs(dead, { data: row, db: fromDrizzle(tx, query) })).length, 0);
    await stage(tx, name, [row]);
  });
  const [replacement] = await boss.fetch(name);
  assert.notEqual(replacement.id, id);
  assert.deepEqual(replacement.data, row);
  assert.equal(await publish(0, [replacement], await build(0, [replacement])), 1);
  assert.equal((await boss.complete(name, replacement)).affected, 1);
}
async function renameRoot(name, retentionSeconds) {
  return db.transaction(async (tx) => {
    await tx.execute(query`update organization set org_name=${name} where id=1`);
    const payloads = [
      await entries(tx, 0, [{ change: { kind: "organization", organizationId: 1 } }]),
      await entries(tx, 1, [{ organizationId: 1, scope: "subtree" }]),
    ];
    const ids = [];
    for (const [i, q] of queues.entries()) {
      const id = await boss.send(q.expand, payloads[i][0], { retentionSeconds, db: fromDrizzle(tx, query) });
      assert(id);
      ids.push(id);
    }
    return ids;
  });
}

async function stateSnapshot() {
  const rows = merged
    ? await sql`
    select 'u' as kind,user_id as id,requested_version as version,dirty_at,source_version from user_document
    union all
    select 'o',organization_id,requested_version,dirty_at,source_version from organization_document
    order by kind,id`
    : await sql`
    select 'u' as kind,user_id as id,version,rs.status,source_version from user_document_rebuild_state rs join user_document using(user_id)
    union all
    select 'o',organization_id,version,rs.status,source_version from organization_document_rebuild_state rs join organization_document using(organization_id)
    order by kind,id`;
  assert.equal(rows.length, 6);
  for (const row of rows) {
    if (merged) assert.equal(row.dirty_at, null);
    else assert.equal(row.status, "processed");
    assert.equal(row.version, row.source_version);
  }
  return Object.fromEntries(rows.map((row) => [row.kind + row.id, row.version]));
}
async function paths(expected) {
  const [row] = await sql`select
    (select name from organization_document where organization_id=1) as root,
    (select path #>> '{0,name}' from organization_document where organization_id=2) as leaf,
    (select public_employments #>> '{0,organization,path,0,name}' from user_document where user_id=1) as employee`;
  assert.deepEqual(row, { root: expected, leaf: expected, employee: expected });
}
async function replayExpansion() {
  for (const [i, q] of queues.entries()) await startRebuild(i, q);
  await change([1, 2], false);
  await db.transaction(async (tx) => {
    await tx.execute(query`insert into position(post_code,post_name) values('p1','Member')`);
    await tx.execute(query`insert into employment(user_id,dept_id,pos_id,is_primary) values(1,2,1,true)`);
    await stage(tx, queues[0].expand, await entries(tx, 0, [{ change: { kind: "employment", userId: 1 } }]));
  });
  await idle();
  await check(false);
  await paths("Root");
  for (const q of queues) await boss.offWork(q.expand, { wait: true });
  const start = await stateSnapshot();
  const copies = [];
  const ids = await renameRoot("Current", 60);
  for (const [i, q] of queues.entries()) {
    const [old] = await boss.fetch(q.expand);
    assert.equal(old.id, ids[i]);
    assert.equal((await boss.fail(q.expand, old)).affected, 1);
    const [fresh] = await boss.fetch(q.expand);
    assert.equal(fresh.id, old.id);
    copies.push(fresh.data);
    assert.equal(fresh.retryCount, old.retryCount + 1);
    await assert.rejects(expand(i, old), /lost (expand )?attempt/);
    await expand(i, fresh);
    if (noOutbox) await assert.rejects(expand(i, fresh), /lost expand attempt/);
    else {
      assert.equal((await boss.complete(q.expand, fresh)).affected, 1);
      await expand(i, fresh);
    }
    const [settled] = await boss.findJobs(q.expand, { id: fresh.id });
    assert.equal(settled.state, "completed");
  }
  await idle();
  const after = await stateSnapshot();
  for (const [key, value] of Object.entries(start))
    assert.equal(BigInt(after[key]) - BigInt(value), ["u1", "o1", "o2"].includes(key) ? 1n : 0n);
  await paths("Current");
  await check(false);
  console.log(mode, "stale attempt and replay: exactly one new version for employee, root and leaf");
  for (const [i, q] of queues.entries()) {
    const id = await boss.send(q.expand, copies[i]);
    assert(id && id !== ids[i]);
    const [copy] = await boss.fetch(q.expand);
    assert.equal(copy.id, id);
    await expand(i, copy);
    if (!noOutbox) assert.equal((await boss.complete(q.expand, copy)).affected, 1);
  }
  await idle();
  const repeated = await stateSnapshot();
  for (const key of Object.keys(after)) {
    const extra = noOutbox && ["u1", "o1", "o2"].includes(key);
    assert.equal(BigInt(repeated[key]) - BigInt(after[key]), extra ? 1n : 0n);
  }
  await paths("Current");
  console.log(
    mode,
    "same payload under new job ID, additional versions:",
    Object.keys(after).filter((k) => after[k] !== repeated[k]),
  );
}
async function waitForExpiry(name, ids) {
  const alive = async () => (await boss.findJobs(name)).filter((job) => ids.includes(job.id)).length;
  assert.equal(await alive(), ids.length);
  for (let n = 0; n < 80 && (await alive()); n++) await Bun.sleep(100);
  assert.equal(await alive(), 0);
}
async function expireExpansion(reverted) {
  const previous = await stateSnapshot();
  const lost = [await renameRoot(reverted ? "Temporary" : "Changed", 1)];
  if (reverted) lost.push(await renameRoot("Changed", 1));
  await Promise.all(
    queues.map((q, i) =>
      waitForExpiry(
        q.expand,
        lost.map((pair) => pair[i]),
      ),
    ),
  );
  await idle();
  assert.equal((await boss.findJobs(dead)).length, 0);
  assert.deepEqual(await stateSnapshot(), previous);
  const [source] = await sql`select org_name from organization where id=1`;
  assert.equal(source.org_name, "Changed");
  await paths(reverted ? "Changed" : "Current");
  const reports = await verifyDocuments();
  const faults = reports.map((r) => r.failures.map((f) => f.code));
  for (const codes of faults) assert.equal(codes.includes("unprocessed-outbox"), !noOutbox);
  assert.equal(faults[0].includes("document-authoritative-mismatch"), !reverted);
  assert.equal(faults[1].includes("source-mismatch"), !reverted);
  if (!reverted)
    assert.deepEqual(reports[1].failures.find((f) => f.code === "source-mismatch").organizationIds, [1, 2]);
  for (const report of reports) assert.equal(report.status, noOutbox && reverted ? "passed" : "failed");
  console.log(
    mode,
    reverted ? "expired rename then undo" : "expired rename",
    "no pending versions, no dead letters",
    faults,
  );
  if (!noOutbox) {
    for (const [i, q] of queues.entries()) {
      await db.transaction(async (tx) => {
        const pending = await tx.execute(
          query`select id as "outboxId" from ${processors[i].probe.tables.outbox} where status='pending' for update`,
        );
        assert.equal(pending.length, lost.length);
        await stage(tx, q.expand, pending);
      });
      await boss.work(q.expand, workers, ([job]) => expand(i, job));
    }
    await idle();
    for (const q of queues) await boss.offWork(q.expand, { wait: true });
  } else if (!reverted) {
    for (const [i, kind] of kinds.entries()) {
      await db.transaction(async (tx) => {
        const all = await tx.execute(query`select id from ${query.identifier(kind)} order by id`);
        const requests = await processors[i].probe.registerRebuilds(
          tx,
          all.map((r) => r.id),
          new Date(),
        );
        await stage(tx, queues[i].rebuild, requests);
      });
    }
  }
  await idle();
  await paths("Changed");
  const recovered = await stateSnapshot();
  const changed = Object.keys(previous).filter((key) => previous[key] !== recovered[key]);
  assert.equal(changed.length, noOutbox ? (reverted ? 0 : 6) : 3);
  for (const report of await verifyDocuments()) assert.equal(report.status, "passed", JSON.stringify(report));
  console.log(mode, "final content verified, advanced versions:", changed);
}
async function checkReaders(expected, version, organizationVisible = expected === "document") {
  const users = createInternalUserDocumentQuery(db);
  const organizations = createOrganizationDocumentQuery(db);
  const login = createUserLoginQuery(db);
  const [subject] = await sql`select subject_identifier from "user" where id=2`;
  const result = await createDocumentFactsReader({ db, cache: createSubjectFactsRedisCache(cache) }).read(
    subject.subject_identifier,
  );
  assert.equal(result.kind, expected);
  assert.equal(result.record?.sourceVersion, version);
  const userHits = await users.searchDocuments({ select: ["username"] }, "alpha");
  const orgHits = await organizations.search({ select: ["code"] });
  const visible = expected === "document";
  assert.equal(
    userHits.items.some((u) => u.username === "u2"),
    visible,
  );
  assert.equal(
    orgHits.items.some((o) => o.code === "O2"),
    organizationVisible,
  );
  if (visible) {
    assert.equal((await users.getDetailByUsername("u2", "alpha")).name, "Two");
    assert.equal((await login.getLoginProfileByUserId(2)).name, "Two");
  } else {
    await assert.rejects(users.getDetailByUsername("u2", "alpha"), { httpStatus: 404 });
    await assert.rejects(login.getLoginProfileByUserId(2), { httpStatus: 404 });
  }
  if (organizationVisible) assert.equal((await organizations.getByCode("O2")).name, "Leaf");
  else await assert.rejects(organizations.getByCode("O2"), { httpStatus: 404 });
  console.log(mode, "directory, login profile and subject facts:", expected, version ?? "no version");
}

async function firstPublication() {
  for (const q of queues) {
    for (let n = 0; n < 100 && (await boss.findJobs(q.rebuild)).length < 2; n++) await Bun.sleep(50);
    const waiting = await boss.findJobs(q.rebuild);
    assert.equal(waiting.length, 2);
    assert(waiting.every((j) => j.state === "created"));
  }
  for (const kind of kinds) {
    const table = sql(`${kind}_document`);
    const rows = await sql`select requested_version, source_version, search_visible from ${table}`;
    assert.equal(rows.length, 2);
    for (const row of rows)
      assert.deepEqual(row, { requested_version: "1", source_version: null, search_visible: false });
    await assert.rejects(sql`update ${table} set dirty_at=null`, {
      code: "23514",
      constraint_name: `${kind}_document_publication_check`,
    });
    await assert.rejects(sql`update ${table} set source_version=1`, {
      code: "23514",
      constraint_name: `${kind}_document_publication_check`,
    });
  }
  await checkReaders("missing");
  for (const report of await verifyDocuments()) {
    assert.equal(report.status, "failed");
    assert.equal(report.counts.documents, 0);
    assert.equal(report.counts.tombstones, 0);
    assert.equal(report.failures.find((f) => f.code === "unpublished-version")?.count, 2);
  }
  console.log(
    mode,
    "first publication paused: two pending per kind, zero documents or tombstones, invalid rows rejected",
  );
  for (const [i, q] of queues.entries()) await startRebuild(i, q);
}

async function contention() {
  for (const [i, q] of queues.entries()) {
    const kind = kinds[i];
    const doc = sql(`${kind}_document`),
      key = sql(`${kind}_id`);
    const [before] = await sql`select source_version from ${doc} where ${key}=2`;
    const first = String(BigInt(before.source_version) + 1n);
    const second = String(BigInt(first) + 1n);
    await boss.offWork(q.rebuild, { wait: true });
    const change = i === 0 ? { change: { kind: "user", userId: 2 } } : { organizationId: 2, scope: "self" };
    const id = await boss.send(q.expand, change);
    assert(id);
    const conflicts = [];
    const dirty = new Date();
    await db.transaction(async (tx) => {
      const [{ pid }] = await tx.execute(query`select pg_backend_pid() as pid`);
      const [request] = await processors[i].probe.registerRebuilds(tx, [2], dirty);
      assert.equal(request.version, first);
      await stage(tx, q.rebuild, [request]);
      const [reader] = await sql`select source_version from ${doc} where ${key}=2`;
      assert.equal(reader.source_version, before.source_version);
      const lock = sql`select source_version from ${doc} where ${key}=2 for update nowait`;
      if (merged) await assert.rejects(lock, { code: "55P03" });
      else assert.equal((await lock)[0].source_version, before.source_version);
      await boss.work(q.expand, workers, async ([job]) => {
        try {
          await expand(i, job);
        } catch (error) {
          conflicts.push(error.cause?.code ?? error.code);
          throw error;
        }
      });
      for (let n = 0; n < 100; n++) {
        const [wait] =
          await sql`select exists (select from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))) as blocked`;
        if (wait.blocked) return;
        await Bun.sleep(50);
      }
      throw Error("second registration did not wait for the first transaction");
    });
    for (let n = 0; n < 100 && (await boss.findJobs(q.rebuild)).filter((j) => j.state === "created").length < 2; n++)
      await Bun.sleep(50);
    await boss.offWork(q.expand, { wait: true });
    assert.deepEqual(conflicts, ["40001"]);
    const [retried] = await boss.findJobs(q.expand, { id });
    assert.equal(retried.retryCount, 1);
    assert.equal(retried.state, "completed");
    if (merged) {
      const [row] = await sql`select requested_version,dirty_at,source_version from ${doc} where ${key}=2`;
      assert.deepEqual(row, { requested_version: second, dirty_at: dirty, source_version: before.source_version });
      await assert.rejects(sql`update ${doc} set requested_version=source_version-1 where ${key}=2`, { code: "23514" });
    }
    const batch = await boss.fetch(q.rebuild, { batchSize: 2 });
    assert.equal(batch.length, 2);
    const older = batch.find((job) => job.data.version === first);
    const newer = batch.find((job) => job.data.version === second);
    assert(older && newer);
    assert.equal(await publish(i, [older], await build(i, [older])), 0);
    const [unchanged] = await sql`select source_version from ${doc} where ${key}=2`;
    assert.equal(unchanged.source_version, before.source_version);
    assert.equal(await publish(i, [newer], await build(i, [newer])), 1);
    assert.equal((await boss.complete(q.rebuild, batch)).affected, 2);
    const [published] = await sql`select source_version from ${doc} where ${key}=2`;
    assert.equal(published.source_version, second);
    console.log(
      mode,
      kind,
      "registration locks document:",
      merged,
      "concurrent expansion retried after 40001, versions:",
      before.source_version,
      first,
      second,
    );
  }
  await stateSnapshot();
  await check(false);
}

async function missedDeletion() {
  const q = queues[0];
  const before = await stateSnapshot();
  const id = await db.transaction(async (tx) => {
    await tx.execute(query`update "user" set is_delete=true where id=2`);
    const [source] = await entries(tx, 0, [{ change: { kind: "user", userId: 2 } }]);
    return boss.send(q.expand, source, { retentionSeconds: 1, db: fromDrizzle(tx, query) });
  });
  assert(id);
  await waitForExpiry(q.expand, [id]);
  assert.equal((await boss.findJobs(dead)).length, 0);
  assert.deepEqual(await stateSnapshot(), before);
  await checkReaders("document", before.u2);
  const [userReport, orgReport] = await verifyDocuments();
  assert.equal(orgReport.status, "passed");
  assert.equal(userReport.status, "failed");
  assert.deepEqual(
    userReport.failures.map((f) => f.code),
    ["document-identity-mismatch"],
  );
  console.log(
    mode,
    "expired user deletion: no pending versions or dead letters, old profile still visible, full verification failed",
  );
  await db.transaction(async (tx) => {
    const missing = await tx.execute(query`select u.id from "user" u join user_document d on u.id=d.user_id
      where u.is_delete and d.search_visible order by u.id`);
    assert.deepEqual(
      missing.map((r) => r.id),
      [2],
    );
    await stage(
      tx,
      q.rebuild,
      await processors[0].probe.registerRebuilds(
        tx,
        missing.map((r) => r.id),
        new Date(),
      ),
    );
  });
  await startRebuild(0, q);
  await idle();
  const after = await stateSnapshot();
  assert.deepEqual(after, { ...before, u2: String(BigInt(before.u2) + 1n) });
  await checkReaders("tombstone", after.u2, true);
  for (const report of await verifyDocuments()) assert.equal(report.status, "passed", JSON.stringify(report));
  console.log(mode, "deleted-source comparison repaired only u2, both verifiers passed");
}

async function directDeletion() {
  const name = queues[0].rebuild;
  const toggle = (deleted) =>
    db.transaction(async (tx) => {
      await tx.execute(query`update "user" set is_delete=${deleted} where id=2`);
      const [request] = await processors[0].probe.registerRebuilds(tx, [2], new Date());
      const id = await boss.send(name, request, { db: fromDrizzle(tx, query), retentionSeconds: deleted ? 1 : 60 });
      assert(id);
      return id;
    });
  await toggle(false);
  await idle();
  const restored = await stateSnapshot();
  await checkReaders("document", restored.u2);
  await boss.offWork(name, { wait: true });
  const id = await toggle(true);
  await waitForExpiry(name, [id]);
  const [pending] =
    await sql`select user_id as "targetId",requested_version::text as version from user_document where dirty_at is not null`;
  assert.deepEqual(pending, { targetId: 2, version: String(BigInt(restored.u2) + 1n) });
  const [report] = await verifyDocuments();
  assert.equal(report.status, "failed");
  assert(report.failures.some((f) => f.code === "unpublished-version"));
  await checkReaders("document", restored.u2);
  await reissueUser(pending, id);
  const recovered = await stateSnapshot();
  assert.deepEqual(recovered, { ...restored, u2: pending.version });
  await checkReaders("tombstone", recovered.u2, true);
  for (const report of await verifyDocuments()) assert.equal(report.status, "passed", JSON.stringify(report));
  console.log(mode, "direct user deletion: expired rebuild found by dirty_at, reissued same version, verified");
}

async function mergeVersions() {
  const [info] = await sql`select current_database() as name,
    (select count(*) from user_document_rebuild_state) + (select count(*) from organization_document_rebuild_state)
    + (select count(*) from user_document) + (select count(*) from organization_document) as entries`;
  assert.deepEqual(info, { name: "probe_zero", entries: "0" });
  await sql`drop table user_document_rebuild_state, organization_document_rebuild_state`;
  await sql`alter table user_document alter column subject_identifier drop not null`;
  for (const kind of kinds) {
    const table = sql(`${kind}_document`);
    const time = sql(kind === "user" ? "published_at" : "rebuilt_at");
    const identity = kind === "user" ? sql`(subject_identifier is null) = (source_version is null)` : sql`true`;
    await sql`alter table ${table}
      add column requested_version bigint not null,
      add column dirty_at timestamp,
      alter column source_version drop not null,
      alter column schema_version drop not null,
      alter column ${time} drop default,
      alter column ${time} drop not null,
      add constraint ${sql(`${kind}_document_publication_check`)} check (
        requested_version > 0 and (source_version is null or source_version <= requested_version)
        and (dirty_at is not null) = (source_version is distinct from requested_version)
        and (source_version is not null or not search_visible)
        and (source_version is null) = (schema_version is null)
        and (source_version is null) = (${time} is null)
        and ${identity}
      )`;
    await sql`create index on ${table} (dirty_at) where dirty_at is not null`;
    const [tables] = await sql`select to_regclass(${`${kind}_document_rebuild_state`}) as state,
      to_regclass(${`${kind}_document_outbox`}) as outbox`;
    assert.deepEqual(tables, { state: null, outbox: null });
  }
  console.log(mode, "both Outbox and both Rebuild State tables absent");
}

try {
  await migrate(db, { migrationsFolder: "src/platform/db/migrations" });
  if (noOutbox) {
    const [dbInfo] =
      await sql`select current_database() as name, (select count(*) from user_document_outbox)+(select count(*) from organization_document_outbox) as entries`;
    assert.deepEqual(dbInfo, { name: merged ? "probe_zero" : "probe_two", entries: "0" });
    await sql`drop table user_document_outbox, organization_document_outbox`;
    const [result] =
      await sql`select to_regclass('user_document_outbox') as u, to_regclass('organization_document_outbox') as o`;
    assert.deepEqual(result, { u: null, o: null });
    if (merged) await mergeVersions();
    else console.log("two: both Outbox tables absent");
  }
  await sql`insert into "user" (username,name) values ('u1','One'),('u2','Two')`;
  await sql`insert into organization (org_code,org_name,path,level,org_type,parent_id) values ('O1','Root','/1',1,'部门',-1),('O2','Leaf','/1/2',2,'部门',1)`;
  await sql`insert into organization_closure(ancestor_id,descendant_id,depth) values (1,1,0),(1,2,1),(2,2,0)`;
  if (boss) await startWorkers();
  else await Promise.all(modules.map((m) => m.startConsumers()));
  if (boss) await missingQueue();
  await assert.rejects(change([2], true, { rollback: true }), /rollback/);
  for (const [i, kind] of kinds.entries()) {
    if (!noOutbox) assert.equal((await sql`select id from ${sql(`${kind}_document_outbox`)}`).length, 0);
    if (boss) assert.equal((await boss.findJobs(queues[i].expand)).length, 0);
    const [row] = await sql`select is_delete from ${sql(kind)} where id=2`;
    assert.equal(row.is_delete, false);
  }
  for (const [ids, deleted, version] of [
    [[1, 2], false, "1"],
    [[2], true, "2"],
    [[2], false, "3"],
  ]) {
    await change(ids, deleted, { beforeDrain: merged && version === "1" ? firstPublication : undefined });
    assert.deepEqual(await check(deleted), [version, version]);
    if (merged) await checkReaders(deleted ? "tombstone" : "document", version);
  }
  if (boss) {
    assert.equal(injected.size, 4);
    if (noOutbox) assert.equal(lostExpandResponses.size, 2);
    for (const q of queues)
      for (const name of Object.values(q)) {
        const jobs = await boss.findJobs(name);
        assert.equal(jobs.length, 4);
        assert(jobs.every((j) => j.state === "completed"));
        assert(jobs.some((j) => j.retryCount === 1));
        console.log(name, "retry after injected fault passed");
      }
    await hotUser();
    await isolation();
    await late();
    await retention();
    await replayExpansion();
    await expireExpansion(false);
    await expireExpansion(true);
    if (noOutbox) await contention();
    if (merged) {
      await missedDeletion();
      await directDeletion();
    }
    assert.deepEqual(queueErrors, []);
  }
} finally {
  await boss?.stop();
  await Promise.all(modules.map((m) => m.close()));
  cache.disconnect();
  await sql.end();
}
