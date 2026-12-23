import { expect, test } from "bun:test";
import { documentDeadLetter, documentQueues, startDocumentQueue } from "@backend/documents/jobs";
import { createOrganizationDocumentRecorder } from "@backend/documents/jobs/documents/organization";
import { createUserDocumentRecorder } from "@backend/documents/jobs/documents/user";
import { startDocumentWorkers } from "@backend/documents/jobs/worker";
import { createSourceUnitOfWork } from "@backend/platform/db";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedOrganization } from "@backend/platform/db/testing/seed";
import { getDocumentQueue } from "../../support/document-queue";

const get = useDrizzlePostgresTestHarness({ client: { onnotice() {} } });
const clock = { nowDate: () => new Date() };

test("workers preserve correlation across expansion and retry without logging SQL or source data", async () => {
  const { db, sql, databaseUrl } = get();
  const producer = await getDocumentQueue(db);
  const errors: Record<string, unknown>[] = [];
  const logger = {
    error(fields: Record<string, unknown>) {
      errors.push(fields);
    },
    warn() {},
  };
  const recordOrg = createOrganizationDocumentRecorder({ boss: producer, clock });
  const recordUser = createUserDocumentRecorder({ boss: producer, clock });
  const user = await seedUser(db, { name: "SENSITIVE-NAME" });
  await seedOrganization(db, { id: 1, orgCode: "ORG" });
  await seedOrganization(db, { id: 2, orgCode: "OTHER" });
  const observability = { requestId: "request-a", traceId: "trace-b" };
  await createSourceUnitOfWork(db, logger).transaction(
    async (tx) => {
      await recordOrg(tx, [
        { kind: "updated", organizationId: 1, changedFields: ["name"] },
        { kind: "created", organizationId: 2 },
      ]);
      await recordUser(tx, [{ kind: "user", userId: user.id }]);
    },
    { observability },
  );
  await sql`create function reject_publication() returns trigger language plpgsql as $$
    begin raise exception 'SENSITIVE-DETAIL' using errcode='23514'; end $$`;
  await sql`create trigger reject_publication before update on user_document for each row execute function reject_publication()`;
  await sql`create trigger reject_publication before update on organization_document for each row execute function reject_publication()`;
  await sql`create trigger reject_expansion before insert on user_document for each row execute function reject_publication()`;
  await producer.send(
    documentQueues.user.expand,
    { change: { kind: "user", userId: user.id }, ...observability },
    { retryLimit: 0 },
  );
  const boss = await startDocumentQueue({ databaseUrl, logger });
  try {
    await startDocumentWorkers({
      boss,
      db,
      clock,
      logger,
      user: { concurrency: 1, rebuildBatchSize: 10 },
      organization: { concurrency: 1 },
      subjectFactsRedis: { get: async () => null, setex: async () => {}, del: async () => {} },
    });
    let dead = await producer.findJobs(documentDeadLetter);
    for (let n = 0; n < 300 && dead.length < 4; n++) {
      await Bun.sleep(50);
      dead = await producer.findJobs(documentDeadLetter);
    }
    expect(dead.map((job) => job.sourceName).sort()).toEqual([
      "organization-rebuild",
      "organization-rebuild",
      "user-expand",
      "user-rebuild",
    ]);
    for (const job of dead) {
      expect(job.sourceOutput).toMatchObject({ ...observability, sqlState: "23514" });
      expect(
        errors.some(
          (log) =>
            log.jobId === job.sourceId &&
            log.requestId === observability.requestId &&
            log.traceId === observability.traceId &&
            log.sqlState === "23514",
        ),
      ).toBe(true);
    }
    expect(JSON.stringify([errors, dead.map((job) => job.sourceOutput)])).not.toMatch(
      /SENSITIVE|UPDATE |INSERT |stack/i,
    );
  } finally {
    await boss.stop();
  }
}, 25_000);
