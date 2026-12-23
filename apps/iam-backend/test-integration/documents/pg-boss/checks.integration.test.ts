import { expect, test } from "bun:test";
import { documentDeadLetter, documentQueues, startDocumentQueue } from "@backend/documents/jobs";
import { startDocumentChecks } from "@backend/documents/jobs/checks";
import { documentChecks } from "@backend/documents/jobs/options";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { drainDocuments, getDocumentQueue } from "../../support/document-queue";

const get = useDrizzlePostgresTestHarness({ client: { onnotice() {} } });

test("scheduled checks report a single dead letter, overdue publication and unregistered source drift", async () => {
  const { db, databaseUrl, sql } = get();
  const user = await seedUser(db, { username: "ready", name: "Before" });
  const producer = await getDocumentQueue(db);
  await sql`INSERT INTO user_document(user_id,requested_version,dirty_at,search_visible)
    VALUES (${user.id},1,now()-interval '1 hour',false)`;
  const name = documentQueues.user.expand;
  await producer.send(name, { change: { kind: "user", userId: user.id } }, { retryLimit: 0 });
  const [failed] = await producer.fetch(name);
  if (!failed) throw new Error("Missing expansion");
  await producer.fail(name, failed);
  expect(await producer.findJobs(documentDeadLetter)).toHaveLength(1);
  const alerts: Record<string, unknown>[] = [];
  const warnings: Record<string, unknown>[] = [];
  const logger = {
    error(fields: Record<string, unknown>) {
      alerts.push(fields);
    },
    warn(fields: Record<string, unknown>) {
      warnings.push(fields);
    },
  };
  const boss = await startDocumentQueue({ databaseUrl, logger });
  const queue = documentChecks.user;
  async function run(check: string) {
    const id = await producer.send(queue, { check }, { singletonKey: `manual-${check}` });
    if (!id) throw new Error("Could not enqueue check");
    for (let n = 0; n < 150; n++) {
      const [job] = await producer.findJobs(queue, { id });
      if (job?.state === "completed") return job.output;
      await Bun.sleep(40);
    }
    throw new Error("Document check did not run");
  }
  try {
    await startDocumentChecks({ boss, db, logger, clock: { nowDate: () => new Date() } }, "user", 100);
    expect((await boss.getSchedules(queue)).map((job) => job.key).sort()).toEqual(["backlog", "verify"]);
    expect(await run("backlog")).toMatchObject({ dead: true, overdue: true });
    expect(alerts).toContainEqual({ kind: "user", dead: true, overdue: true });
    await producer.send(documentQueues.user.rebuild, { targetId: user.id, version: "1" });
    await drainDocuments(db, "user");
    expect(await run("verify")).toMatchObject({ status: "passed" });
    await sql`UPDATE "user" SET name='Changed' WHERE id=${user.id}`;
    expect(await run("verify")).toMatchObject({
      status: "failed",
      failures: [{ code: "document-authoritative-mismatch", count: 1 }],
    });
    expect(warnings).toContainEqual({
      kind: "user",
      failures: [{ code: "document-authoritative-mismatch", count: 1 }],
    });
  } finally {
    await boss.stop();
  }
}, 25_000);

test("restarting after two missed days schedules a single catch-up verification", async () => {
  const { db, databaseUrl, sql } = get();
  const logger = { error() {}, warn() {} };
  const clock = { nowDate: () => new Date() };
  const initial = await startDocumentQueue({ databaseUrl, logger });
  try {
    await startDocumentChecks({ boss: initial, db, logger, clock }, "organization", 1);
  } finally {
    await initial.stop();
  }
  const name = documentChecks.organization;
  await sql`UPDATE pgboss.schedule SET created_on=now()-interval '3 days',sent_on=now()-interval '2 days' WHERE name=${name} AND key='verify'`;
  await sql`UPDATE pgboss.version SET cron_on=now()-interval '2 days'`;
  const boss = await startDocumentQueue({ databaseUrl, logger });
  try {
    await startDocumentChecks({ boss, db, logger, clock }, "organization", 1);
    const verifications = async () =>
      (await boss.findJobs<{ check: string }>(name)).filter((job) => job.data.check === "verify");
    for (let n = 0; n < 150; n++) {
      if ((await verifications()).some((job) => job.state === "completed")) break;
      await Bun.sleep(40);
    }
    expect((await verifications()).map((job) => job.output)).toEqual([{ status: "passed", failures: [] }]);
  } finally {
    await boss.stop();
  }
}, 20_000);
