import {
  createSourceUnitOfWork,
  type Database,
  type SourceUnitOfWork,
  type SqlSession,
  verifyDatabaseConnection,
} from "@backend/platform/db";
import { sql } from "drizzle-orm";
import { fromDrizzle, PgBoss, type Queue, type QueueResult } from "pg-boss";
import type { DocumentKind, DocumentRebuildRequest } from "../core/update";
import { DOCUMENT_RETENTION_SECONDS, documentChecks, documentDeadLetter, documentQueues } from "./options";

export type DocumentQueue = PgBoss;
export interface DocumentLogger {
  error(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

const retention = { retentionSeconds: DOCUMENT_RETENTION_SECONDS, deleteAfterSeconds: 7 * 24 * 60 * 60 };
const work = {
  notify: true,
  ...retention,
  retryLimit: 2,
  retryDelay: 1,
  retryBackoff: true,
  expireInSeconds: 15 * 60,
  deadLetter: documentDeadLetter,
};
const monitored = { ...work, heartbeatSeconds: 30 };

interface Definition {
  name: string;
  policy: "standard" | "short";
  options: Omit<Queue, "name" | "policy" | "partition">;
}
const queues: Definition[] = [
  { name: documentDeadLetter, policy: "standard", options: { ...retention, warningQueueSize: 1 } },
  ...Object.values(documentQueues).flatMap(({ expand, rebuild }) => [
    // Expansion locks the job through commit. An automatic heartbeat would wait on that same row.
    { name: expand, policy: "standard" as const, options: work },
    { name: rebuild, policy: "standard" as const, options: monitored },
  ]),
  ...Object.values(documentChecks).map((name) => ({
    name,
    policy: "short" as const,
    options: { ...monitored, retryLimit: 1 },
  })),
];

function matchesOptions(queue: QueueResult, options: Definition["options"]) {
  return (
    (queue.heartbeatSeconds ?? null) === (options.heartbeatSeconds ?? null) &&
    Object.entries(options).every(([key, value]) => Reflect.get(queue, key) === value)
  );
}

export async function clearDocumentJobs(tx: SqlSession) {
  const names = queues.map((queue) => queue.name);
  await tx.execute(sql`DELETE FROM pgboss.job WHERE name=ANY(${sql.param(names)}::text[])`);
}

export async function migrateDocumentQueues(db: Database) {
  const boss = new PgBoss({ db: fromDrizzle(db, sql), schedule: false, supervise: false, registerInstance: false });
  const errors: Error[] = [];
  boss.on("error", (error) => errors.push(error));
  try {
    await boss.start();
    for (const { name, policy, options } of queues) {
      const current = await boss.getQueue(name);
      if (!current) await boss.createQueue(name, { ...options, policy });
      else if (current.policy !== policy) throw new Error(`Unexpected document queue policy for ${name}`);
      else if (!matchesOptions(current, options)) {
        await boss.updateQueue(name, { ...options, heartbeatSeconds: options.heartbeatSeconds ?? null });
      }
    }
    if (errors.length) throw new AggregateError(errors, "Document queue migration failed");
  } finally {
    await boss.stop();
  }
}

type QueueInput = { logger: DocumentLogger } & ({ db: Database } | { databaseUrl: string });

function documentQueue(input: QueueInput) {
  const { logger } = input;
  const boss = new PgBoss({
    ...("databaseUrl" in input
      ? {
          connectionString: input.databaseUrl,
          max: 2,
          useListenNotify: true,
          supervise: true,
          application_name: "iam-document-queue",
        }
      : { db: fromDrizzle(input.db, sql), supervise: false }),
    schedule: "databaseUrl" in input,
    registerInstance: false,
    migrate: false,
  });
  boss.on("error", (error) => logger.error({ errorType: error.name }, "Document queue error"));
  boss.on("warning", (warning) => logger.warn({ warning: warning.message }, "Document queue warning"));
  return boss;
}

async function start(boss: DocumentQueue) {
  try {
    await boss.start();
    const installed = new Map((await boss.getQueues(queues.map((q) => q.name))).map((q) => [q.name, q]));
    for (const { name, policy, options } of queues) {
      const queue = installed.get(name);
      if (!queue || queue.policy !== policy || !matchesOptions(queue, options)) {
        throw new Error(`Unexpected configuration for ${name}. Run iam-ops db migrate`);
      }
    }
    return boss;
  } catch (error) {
    await boss.stop();
    throw error;
  }
}

export function startDocumentQueue(input: QueueInput) {
  return start(documentQueue(input));
}

export function createDocumentSource(db: Database, logger: DocumentLogger) {
  const boss = documentQueue({ db, logger });
  const source = createSourceUnitOfWork(db, logger);
  let starting: Promise<DocumentQueue> | undefined;
  let closing: Promise<void> | undefined;
  function ready() {
    if (closing) throw new Error("Document source closed");
    starting ??= start(boss).catch((error) => {
      starting = undefined;
      throw error;
    });
    return starting;
  }
  const uow: SourceUnitOfWork = {
    async transaction(callback, options) {
      await ready();
      return source.transaction(callback, options);
    },
  };
  return {
    boss,
    uow,
    async verifyDatabase() {
      await verifyDatabaseConnection(db);
      await ready();
    },
    close() {
      closing ??= starting
        ? starting.then(
            () => boss.stop(),
            () => {},
          )
        : boss.stop();
      return closing;
    },
  };
}

export async function enqueueDocuments(boss: DocumentQueue, tx: SqlSession, name: string, payloads: readonly object[]) {
  if (!payloads.length) return;
  const ids = await boss.insert(
    name,
    payloads.map((data) => ({ data })),
    { db: fromDrizzle(tx, sql), returnId: true },
  );
  if (ids?.length !== payloads.length) throw new Error(`Incomplete enqueue for ${name}`);
}

export function enqueueRebuilds(
  boss: DocumentQueue,
  tx: SqlSession,
  kind: DocumentKind,
  requests: readonly DocumentRebuildRequest[],
) {
  return enqueueDocuments(boss, tx, documentQueues[kind].rebuild, requests);
}
