import { createOrganizationDocumentVerifier } from "@backend/documents/core/organization/maintenance";
import type { DocumentKind } from "@backend/documents/core/update";
import { createCurrentUserDocumentPostgresReadiness } from "@backend/documents/core/user/maintenance";
import type { Database } from "@backend/platform/db";
import { organizationDocuments, userDocuments } from "@backend/platform/db/schema/public";
import { sql } from "drizzle-orm";
import { failedDocumentJob } from "./diagnostics";
import { documentChecks, documentDeadLetter, documentQueues } from "./options";
import type { DocumentLogger, DocumentQueue } from "./queue";

export async function startDocumentChecks(
  {
    boss,
    db,
    logger,
    clock,
  }: { boss: DocumentQueue; db: Database; logger: DocumentLogger; clock: { nowDate(): Date } },
  kind: DocumentKind,
  batchSize: number,
) {
  const name = documentChecks[kind];
  const { expand, rebuild } = documentQueues[kind];
  const table = kind === "user" ? userDocuments : organizationDocuments;
  await boss.work<{ check: "verify" | "backlog" }>(
    name,
    { pollingIntervalSeconds: 30, perJobResults: true },
    async ([job]) => {
      if (!job) throw new Error("Missing document check");
      try {
        if (job.data.check === "verify") {
          const report =
            kind === "user"
              ? await createCurrentUserDocumentPostgresReadiness({
                  db,
                  clock,
                  config: { buildBatchSize: batchSize },
                }).verify({ batchSize, signal: job.signal })
              : await createOrganizationDocumentVerifier({ db, clock }).verify({ signal: job.signal });
          const failures = report.failures.map(({ code, count }) => ({ code, count }));
          if (failures.length) logger.warn({ kind, failures }, "Document verification found differences");
          return [{ id: job.id, status: "completed", output: { status: report.status, failures } }];
        }
        if (job.data.check !== "backlog") throw new Error("Unknown document check");
        const [state] = await db.execute<{ dead: boolean; overdue: boolean }>(sql`
        SELECT EXISTS(SELECT FROM pgboss.job WHERE name=${documentDeadLetter}
            AND source_name IN (${expand},${rebuild},${name}) AND state IN ('created','retry')) AS dead,
          EXISTS(SELECT FROM pgboss.job WHERE name IN (${expand},${rebuild})
            AND state IN ('created','retry','active') AND created_on < now() - interval '5 minutes')
          OR EXISTS(SELECT FROM ${table} WHERE dirty_at < (now() AT TIME ZONE 'UTC') - interval '5 minutes') AS overdue`);
        if (state?.dead || state?.overdue) logger.error({ kind, ...state }, "Document work requires attention");
        return [{ id: job.id, status: "completed", output: state }];
      } catch (error) {
        return [failedDocumentJob(logger, kind, "check", job, error)];
      }
    },
  );
  await boss.schedule(name, "*/5 * * * *", { check: "backlog" }, { key: "backlog", singletonKey: "backlog" });
  await boss.schedule(
    name,
    kind === "user" ? "0 3 * * *" : "30 3 * * *",
    { check: "verify" },
    { key: "verify", tz: "Asia/Shanghai", missed: "once", singletonKey: "verify" },
  );
}
