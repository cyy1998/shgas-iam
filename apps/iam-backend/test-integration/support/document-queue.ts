import { afterAll } from "bun:test";
import type { DocumentKind } from "@backend/documents/core/update";
import { type DocumentQueue, documentQueues, startDocumentQueue } from "@backend/documents/jobs";
import { createDocumentConsumer } from "@backend/documents/jobs/worker";
import type { Database } from "@backend/platform/db";

const queues = new Map<Database, Promise<DocumentQueue>>();
const clock = { nowDate: () => new Date() };

export function getDocumentQueue(db: Database) {
  const current = queues.get(db);
  if (current) return current;
  const pending = startDocumentQueue({ db, logger: console });
  queues.set(db, pending);
  return pending;
}
afterAll(async () => {
  const resources = [...queues.values()];
  queues.clear();
  await Promise.all(resources.map(async (q) => (await q).stop()));
});

export async function resetDocumentQueue(db: Database) {
  await db.$client`delete from pgboss.job`;
}

export async function drainDocuments(
  db: Database,
  only?: DocumentKind,
  cache: { invalidate: (subjectIdentifier: string) => Promise<void> } = { invalidate: async () => {} },
) {
  const boss = await getDocumentQueue(db);
  const published: Record<DocumentKind, number[]> = { user: [], organization: [] };
  for (const kind of ["user", "organization"] as const) {
    if (only && kind !== only) continue;
    const names = documentQueues[kind];
    const consumer = createDocumentConsumer({ boss, db, clock, logger: console }, kind, cache, 100);
    for (;;) {
      const [job] = await boss.fetch(names.expand);
      if (!job) break;
      await consumer.expand(job);
    }
    const targets = new Set<number>();
    for (;;) {
      const jobs = await boss.fetch(names.rebuild, { batchSize: 100 });
      if (!jobs.length) break;
      const batch = await consumer.rebuild(jobs);
      if (batch.results.some((r) => r.status !== "completed")) throw new Error(`Failed to publish ${kind} document`);
      for (const id of batch.published) targets.add(id);
      if ((await boss.complete(names.rebuild, jobs)).affected !== jobs.length)
        throw new Error("Lost document attempts");
    }
    published[kind] = [...targets].sort((a, b) => a - b);
  }
  return published;
}
