import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { createOrganizationDocumentQuery } from "@backend/documents/core/organization";
import { documentDeadLetter, documentQueues } from "@backend/documents/jobs";
import {
  createDocumentBackfillDrainProbe,
  DocumentBackfillDrainFailedError,
} from "@backend/documents/jobs/documents/drain";
import { captureRejection } from "@iam/test-support/assertions";
import { resetRedisTestDatabase } from "@iam/test-support/external-test-resources";
import { createOpsDocumentWorker } from "../support/document-worker";
import { createOpsPostgresTestHarness } from "../support/postgres-test-harness";
import { runOpsCommand } from "../support/run-ops-command";

let harness: Awaited<ReturnType<typeof createOpsPostgresTestHarness>>;
let worker: Awaited<ReturnType<typeof createOpsDocumentWorker>>;
let stopExecutors: Array<() => Promise<void> | void>;
beforeAll(async () => {
  harness = await createOpsPostgresTestHarness();
});
afterAll(async () => {
  await harness?.close();
});
beforeEach(async () => {
  stopExecutors = [];
  await harness.reset();
  worker = await createOpsDocumentWorker(harness, stopExecutors);
  await harness.sql`INSERT INTO organization (id,org_code,org_name,parent_id,path,level,org_type)
    VALUES (1,'ROOT','Root',-1,'/1',1,'部门'), (2,'CHILD','Child',1,'/1/2',2,'部门')`;
  await harness.sql`INSERT INTO organization_closure (ancestor_id,descendant_id,depth) VALUES (1,1,0),(1,2,1),(2,2,0)`;
});
afterEach(async () => {
  await resetRedisTestDatabase(stopExecutors);
});

function command(operation: "repair" | "backfill", args: string[] = []) {
  return runOpsCommand({
    args: ["organization-document", operation, ...args],
    env: {
      NODE_ENV: "test",
      IAM_OPS_DATABASE_URL: harness.databaseUrl,
      IAM_OPS_REDIS_URL: "redis://127.0.0.1:1/15",
      IAM_OPS_LOG_FORMAT: "json",
      IAM_OPS_LOG_LEVEL: "info",
    },
  });
}

async function published(rootName: string, version: string) {
  const search = createOrganizationDocumentQuery(harness.db);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const [row] = await harness.sql`SELECT source_version FROM organization_document WHERE organization_id=2`;
    if (row?.source_version === version) {
      const { items } = await search.search({
        filter: { field: "code", op: "eq", value: "CHILD" },
        select: ["code", "name", "type", "status", "level", "isVirtual", "isEntity", "path"],
      });
      expect(items[0]?.path?.[0]?.name).toBe(rootName);
      return;
    }
    await Bun.sleep(25);
  }
  throw new Error("Child did not publish the expected version");
}

async function deadLetter(name: string, data: object) {
  await worker.boss.send(name, data, { retryLimit: 0 });
  const [job] = await worker.boss.fetch(name);
  if (!job) throw new Error("Expected a queued job");
  await worker.boss.fail(name, job.id, { message: "controlled failure" });
}

test("repair redrives a failed subtree expansion without replaying a user dead letter", async () => {
  await command("backfill");
  await worker.startConsumers("organization");
  await published("Root", "1");
  await worker.close();
  worker = await createOpsDocumentWorker(harness, stopExecutors);
  await harness.sql`UPDATE organization SET org_name='Recovered root' WHERE id=1`;
  const drain = createDocumentBackfillDrainProbe({
    databaseUrl: harness.databaseUrl,
    deadlineMs: 2_000,
    pollIntervalMs: 100,
  });
  stopExecutors.push(drain.close);
  const baseline = await drain.baseline();
  await deadLetter(documentQueues.organization.expand, { organizationId: 1, scope: "subtree" });
  expect(
    await captureRejection(drain.waitUntilDrained({ baseline, signal: AbortSignal.timeout(1_000) })),
  ).toBeInstanceOf(DocumentBackfillDrainFailedError);
  await deadLetter(documentQueues.user.rebuild, { targetId: 1, version: "1" });
  expect(await worker.boss.findJobs(documentDeadLetter)).toHaveLength(2);
  await published("Root", "1");
  const early = await command("repair", ["--stale-before", "1970-01-01T00:00:00Z"]);
  expect(early.output).toContain('"redriven":0');
  const repair = await command("repair", ["--stale-before", "2100-01-01T00:00:00Z"]);
  expect(repair.output).toContain('"redriven":1');
  expect(repair.output).toContain('"publication":"not-verified"');
  expect((await worker.boss.findJobs(documentDeadLetter)).map((job) => job.sourceName)).toEqual([
    documentQueues.user.rebuild,
  ]);
  await worker.startConsumers("organization");
  await published("Recovered root", "2");
  const repeated = await command("repair", ["--stale-before", "2100-01-01T00:00:00Z"]);
  expect(repeated.output).toContain('"redriven":0');
}, 45_000);

test("repair re-enqueues a lost batch at the same requested versions and respects the limit", async () => {
  await command("backfill");
  await worker.boss.deleteQueuedJobs(documentQueues.organization.rebuild);
  const drain = createDocumentBackfillDrainProbe({
    databaseUrl: harness.databaseUrl,
    deadlineMs: 2_000,
    pollIntervalMs: 100,
  });
  stopExecutors.push(drain.close);
  expect(await captureRejection(drain.waitUntilDrained({ signal: AbortSignal.timeout(200) }))).toMatchObject({
    name: "AbortError",
  });
  const args = ["--limit", "1", "--stale-before", "2100-01-01T00:00:00Z"];
  const first = await command("repair", args);
  expect(first.output).toContain('"rebuilds":1');
  expect(await worker.boss.findJobs(documentQueues.organization.rebuild, { where: { state: "created" } })).toHaveLength(
    1,
  );
  const concurrent = await command("repair", args);
  expect(concurrent.output).toContain('"rebuilds":1');
  const repeated = await command("repair", args);
  expect(repeated.output).toContain('"rebuilds":0');
  await worker.startConsumers("organization");
  await published("Root", "1");
  await drain.waitUntilDrained({ signal: AbortSignal.timeout(2_000) });
  const last = await command("repair", args);
  expect(last.output).toContain('"enqueued":0');
}, 45_000);
