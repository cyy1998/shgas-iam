import { setTimeout as sleep } from "node:timers/promises";
import { createMaintenancePostgresResources } from "@backend/platform/db/maintenance";
import { sql } from "drizzle-orm";

type DocumentFailures = {
  userDocumentFailed: number;
  organizationDocumentFailed: number;
};

export class DocumentSyncBlockedError extends Error {}

export class DocumentBackfillDrainFailedError extends Error {
  constructor(readonly report: DocumentFailures) {
    super("Document backfill jobs failed");
  }
}

export function createDocumentBackfillDrainProbe({
  databaseUrl,
  deadlineMs,
  pollIntervalMs = 2_000,
}: {
  databaseUrl: string;
  deadlineMs: number;
  pollIntervalMs?: number;
}) {
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 100 || pollIntervalMs > 60_000) {
    throw new RangeError("pollIntervalMs must be between 100 and 60000");
  }
  const postgres = createMaintenancePostgresResources({ databaseUrl, deadlineMs });

  async function snapshot(includeDeadLetters = false) {
    const {
      documentDeadLetter,
      documentQueues: { user, organization },
    } = await import("..");
    const [row] = await postgres.db.execute<DocumentFailures & { pending: boolean }>(sql`
      SELECT
        count(*) FILTER (WHERE state='failed' AND name IN (${user.expand},${user.rebuild}))::int AS "userDocumentFailed",
        count(*) FILTER (WHERE state='failed' AND name IN (${organization.expand},${organization.rebuild}))::int AS "organizationDocumentFailed",
        count(*) FILTER (WHERE state IN ('created','retry','active')) > 0
          OR EXISTS (SELECT FROM user_document WHERE dirty_at IS NOT NULL)
          OR EXISTS (SELECT FROM organization_document WHERE dirty_at IS NOT NULL)
          OR (${includeDeadLetters} AND EXISTS (
            SELECT FROM pgboss.job WHERE name = ${documentDeadLetter} AND state IN ('created','retry','active')
          )) AS pending
      FROM pgboss.job
      WHERE name IN (${user.expand},${user.rebuild},${organization.expand},${organization.rebuild})
        AND state IN ('created','retry','active','failed')
    `);
    if (!row) throw new Error("Missing document queue snapshot");
    return row;
  }

  async function baseline({ requireDrained = false } = {}): Promise<DocumentFailures> {
    if (requireDrained) {
      const [lock] = await postgres.db.execute<{ acquired: boolean }>(
        sql`SELECT pg_try_advisory_lock(hashtextextended('iam:document-sync', 0)) AS acquired`,
      );
      if (!lock?.acquired) throw new DocumentSyncBlockedError("Document sync is already running");
    }
    const { userDocumentFailed, organizationDocumentFailed, pending } = await snapshot(requireDrained);
    if (requireDrained && pending) throw new DocumentSyncBlockedError("Document work or dead letters remain");
    return { userDocumentFailed, organizationDocumentFailed };
  }

  async function waitUntilDrained(options: { signal?: AbortSignal; baseline?: DocumentFailures } = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const initial = options.baseline ?? (await baseline());
    for (;;) {
      signal?.throwIfAborted();
      const current = await snapshot();
      signal?.throwIfAborted();
      const report = {
        userDocumentFailed: Math.max(0, current.userDocumentFailed - initial.userDocumentFailed),
        organizationDocumentFailed: Math.max(
          0,
          current.organizationDocumentFailed - initial.organizationDocumentFailed,
        ),
      };
      if (report.userDocumentFailed || report.organizationDocumentFailed) {
        throw new DocumentBackfillDrainFailedError(report);
      }
      if (!current.pending) return report;
      await sleep(pollIntervalMs, undefined, { signal });
    }
  }

  return { baseline, waitUntilDrained, close: (reason = "command-completed") => postgres.close(reason) };
}
