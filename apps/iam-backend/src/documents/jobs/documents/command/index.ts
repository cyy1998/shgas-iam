import { type DocumentKind, registerRebuilds } from "@backend/documents/core/update";
import { createMaintenancePostgresResources } from "@backend/platform/db/maintenance";
import { organizationDocuments, organizations, userDocuments, users } from "@backend/platform/db/schema/public";
import type { createLogger } from "@backend/platform/runtime/logger";
import { closeMaintenanceResources, runMaintenanceCommandWithLifecycle } from "@backend/platform/runtime/maintenance";
import { asc, gt, sql } from "drizzle-orm";
import { type DocumentQueue, documentDeadLetter, documentQueues, enqueueRebuilds, startDocumentQueue } from "../..";
import { documentChecks } from "../../options";

interface CommandOptions {
  env: { databaseUrl: string };
  logger: ReturnType<typeof createLogger>;
  deadlineMs: number;
  kind: DocumentKind;
}

type Maintenance =
  | { operation: "backfill"; batchSize: number }
  | { operation: "repair"; limit: number; staleBefore: Date };

export function createDocumentCommandComposition({ env, logger, deadlineMs, kind }: CommandOptions) {
  const postgres = createMaintenancePostgresResources({ databaseUrl: env.databaseUrl, deadlineMs, scope: kind });
  const { db } = postgres;
  let queue: Promise<DocumentQueue> | undefined;
  let closing: Promise<void> | undefined;

  async function backfill(boss: DocumentQueue, batchSize: number, signal: AbortSignal) {
    const source = kind === "user" ? users : organizations;
    let afterId = 0;
    let registered = 0;
    for (;;) {
      signal.throwIfAborted();
      const page = await db
        .select({ id: source.id })
        .from(source)
        .where(gt(source.id, afterId))
        .orderBy(asc(source.id))
        .limit(batchSize);
      const last = page.at(-1);
      if (!last) return { registered, enqueued: registered };
      registered += await db.transaction(async (tx) => {
        signal.throwIfAborted();
        const requests = await registerRebuilds(
          tx,
          kind,
          page.map((row) => row.id),
          new Date(),
        );
        await enqueueRebuilds(boss, tx, kind, requests);
        signal.throwIfAborted();
        return requests.length;
      });
      afterId = last.id;
    }
  }

  async function repair(boss: DocumentQueue, limit: number, staleBefore: Date, signal: AbortSignal) {
    const documents = kind === "user" ? userDocuments : organizationDocuments;
    const id = kind === "user" ? userDocuments.userId : organizationDocuments.organizationId;
    const rebuilds = await db.transaction(async (tx) => {
      const requests = await tx.execute<{ targetId: number; version: string }>(sql`
        SELECT ${id} AS "targetId", ${documents.requestedVersion}::text AS version
        FROM ${documents} WHERE ${documents.dirtyAt} < ${staleBefore.toISOString()}
          AND NOT EXISTS (
            SELECT FROM pgboss.job j
            WHERE (j.name = ${documentQueues[kind].rebuild}
              OR (j.name=${documentDeadLetter} AND j.source_name=${documentQueues[kind].rebuild}))
              AND j.state IN ('created','retry','active')
              AND j.data->>'targetId' = ${id}::text
              AND j.data->>'version' = ${documents.requestedVersion}::text
          )
        ORDER BY ${documents.dirtyAt}, ${id} LIMIT ${limit} FOR UPDATE SKIP LOCKED
      `);
      signal.throwIfAborted();
      if (requests.length) await enqueueRebuilds(boss, tx, kind, requests);
      signal.throwIfAborted();
      return requests.length;
    });
    let redriven = 0;
    for (const sourceName of [...Object.values(documentQueues[kind]), documentChecks[kind]]) {
      signal.throwIfAborted();
      redriven += await boss.redrive(documentDeadLetter, { sourceName, createdBefore: staleBefore, limit });
    }
    return { rebuilds, redriven, enqueued: rebuilds + redriven, limit, staleBefore: staleBefore.toISOString() };
  }

  return {
    async run(command: Maintenance, signal: AbortSignal) {
      signal.throwIfAborted();
      queue ??= startDocumentQueue({ db, logger });
      const boss = await queue;
      signal.throwIfAborted();
      const result =
        command.operation === "backfill"
          ? await backfill(boss, command.batchSize, signal)
          : await repair(boss, command.limit, command.staleBefore, signal);
      signal.throwIfAborted();
      return result;
    },
    shutdown(reason: string) {
      logger.info({ reason, kind, applicationName: postgres.applicationName }, "Document command shutting down");
      if (closing) return closing;
      const stopQueue =
        queue?.then(
          (boss) => boss.stop({ graceful: true }),
          () => {},
        ) ?? Promise.resolve();
      // Cancellation must reach PostgreSQL even if queue startup is waiting on a lock.
      closing =
        reason === "command-completed"
          ? stopQueue.finally(() => postgres.close(reason))
          : closeMaintenanceResources([postgres.close(reason), stopQueue]);
      return closing;
    },
  };
}

export async function executeDocumentCommand(
  options: CommandOptions & {
    signals: Parameters<typeof runMaintenanceCommandWithLifecycle>[0]["signals"];
    command: Maintenance;
  },
) {
  const composition = createDocumentCommandComposition(options);
  const report = await runMaintenanceCommandWithLifecycle({
    signals: options.signals,
    deadlineMs: options.deadlineMs,
    shutdown: composition.shutdown,
    run: (signal) => composition.run(options.command, signal),
  });
  options.logger.info(
    { ...report, kind: options.kind, operation: options.command.operation, publication: "not-verified" },
    "Document work enqueued; wait for publication and run verification",
  );
}
