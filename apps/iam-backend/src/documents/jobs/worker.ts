import { OrganizationDocumentSourceSchema } from "@backend/documents/core/organization/producer";
import {
  createOrganizationDocumentProcessor,
  expandOrganizationDocumentSource,
} from "@backend/documents/core/organization/worker";
import { DocumentTraceSchema } from "@backend/documents/core/trace";
import {
  DocumentAttemptLostError,
  type DocumentKind,
  type DocumentRebuildRequest,
  registerRebuilds,
} from "@backend/documents/core/update";
import { UserDocumentSourceSchema } from "@backend/documents/core/user/producer";
import { createSubjectFactsRedisCache, type SubjectFactsRedisClient } from "@backend/documents/core/user/subject-facts";
import {
  createCurrentUserDocumentProjectionBundle,
  createUserDocumentUpdateProcessor,
  expandUserDocumentSource,
  MAX_USER_DOCUMENT_REBUILD_BATCH_SIZE,
} from "@backend/documents/core/user/worker";
import { DocumentVersionSchema } from "@backend/documents/core/version";
import type { Database, DbTransaction } from "@backend/platform/db";
import { UserDocumentRebuildReason } from "@backend/platform/db/schema/public";
import { sql } from "drizzle-orm";
import { fromDrizzle, type Job, type JobResult } from "pg-boss";
import { z } from "zod";
import { startDocumentChecks } from "./checks";
import { failedDocumentJob } from "./diagnostics";
import { documentQueues } from "./options";
import { type DocumentLogger, type DocumentQueue, enqueueRebuilds } from "./queue";

const rebuildSchema = z.strictObject({
  targetId: z.number().int().positive(),
  version: DocumentVersionSchema,
  reason: z.enum(UserDocumentRebuildReason).optional(),
  ...DocumentTraceSchema.shape,
});

interface ConsumerOptions {
  boss: DocumentQueue;
  db: Database;
  clock: { nowDate(): Date };
  logger: DocumentLogger;
}

export function createDocumentConsumer(
  { boss, db, clock, logger }: ConsumerOptions,
  kind: DocumentKind,
  subjectFactsCache: { invalidate(subjectIdentifier: string): Promise<void> },
  batchSize: number,
) {
  const names = documentQueues[kind];
  const processor =
    kind === "user"
      ? createUserDocumentUpdateProcessor({
          db,
          clock,
          batchSize,
          projection: createCurrentUserDocumentProjectionBundle(),
          subjectFactsCache,
        })
      : createOrganizationDocumentProcessor({ db, clock });

  async function expand(job: Job<unknown>) {
    await db.transaction(
      async (tx) => {
        job.signal?.throwIfAborted();
        const { affected } = await boss.complete(names.expand, job, null, { db: fromDrizzle(tx, sql) });
        if (affected !== 1) throw new DocumentAttemptLostError();
        const now = clock.nowDate();
        if (kind === "user") {
          const { change, ...meta } = UserDocumentSourceSchema.parse(job.data);
          const ids = await expandUserDocumentSource(tx, change, now);
          const requests = await registerRebuilds(tx, kind, ids, now);
          await enqueueRebuilds(
            boss,
            tx,
            kind,
            requests.map((request) => ({ ...request, ...meta })),
          );
        } else {
          const source = OrganizationDocumentSourceSchema.parse(job.data);
          const ids = await expandOrganizationDocumentSource(tx, source);
          const requests = await registerRebuilds(tx, kind, ids, now);
          const { requestId, traceId } = source;
          await enqueueRebuilds(
            boss,
            tx,
            kind,
            requests.map((request) => ({ ...request, requestId, traceId })),
          );
        }
        job.signal?.throwIfAborted();
      },
      { isolationLevel: "repeatable read" },
    );
  }

  async function rebuild(jobs: Job<unknown>[]) {
    const current = new Map<number, { job: Job<unknown>; request: DocumentRebuildRequest }>();
    const outcomes = new Map<string, JobResult>();
    for (const job of jobs) {
      if (job.signal?.aborted) {
        outcomes.set(job.id, failedDocumentJob(logger, kind, "rebuild", job, job.signal.reason));
        continue;
      }
      const parsed = rebuildSchema.safeParse(job.data);
      if (!parsed.success) {
        outcomes.set(job.id, failedDocumentJob(logger, kind, "rebuild", job, parsed.error, "deadletter"));
        continue;
      }
      const { targetId, version } = parsed.data;
      const previous = current.get(targetId);
      if (!previous || BigInt(version) > BigInt(previous.request.version)) {
        if (previous) outcomes.set(previous.job.id, { id: previous.job.id, status: "completed" });
        current.set(targetId, { job, request: { targetId, version } });
      } else outcomes.set(job.id, { id: job.id, status: "completed" });
    }
    const signal = jobs.length === 1 ? jobs[0]?.signal : undefined;
    async function guard(tx: DbTransaction, batch: readonly DocumentRebuildRequest[]) {
      const attempts = batch.map(({ targetId }) => current.get(targetId)!.job);
      if (attempts.some((job) => job.signal?.aborted)) throw new DocumentAttemptLostError();
      const result = await boss.touch(names.rebuild, attempts, { db: fromDrizzle(tx, sql) });
      if (result.affected !== attempts.length) throw new DocumentAttemptLostError();
    }
    const requests = Array.from(current.values(), (entry) => entry.request);
    const published: number[] = [];
    if (requests.length) {
      const result = await processor.rebuild(requests, guard, signal);
      published.push(...result.published);
      for (const targetId of [...result.published, ...result.stale]) {
        const { id } = current.get(targetId)!.job;
        outcomes.set(id, { id, status: "completed" });
      }
      for (const { targetId, error } of result.failed) {
        const { job } = current.get(targetId)!;
        outcomes.set(job.id, failedDocumentJob(logger, kind, "rebuild", job, error));
      }
    }
    const results = jobs.map(({ id }) => {
      const result = outcomes.get(id);
      if (!result) throw new Error("Missing document rebuild outcome");
      return result;
    });
    return { published, results };
  }
  return { expand, rebuild };
}

export async function startDocumentWorkers(
  options: ConsumerOptions & {
    subjectFactsRedis: SubjectFactsRedisClient;
    user?: { concurrency: number; rebuildBatchSize: number };
    organization?: { concurrency: number };
  },
) {
  const { boss, logger } = options;
  const cache = createSubjectFactsRedisCache(options.subjectFactsRedis);
  for (const kind of ["user", "organization"] as const) {
    const config = options[kind];
    if (!config) continue;
    const batchSize =
      "rebuildBatchSize" in config ? Math.min(config.rebuildBatchSize, MAX_USER_DOCUMENT_REBUILD_BATCH_SIZE) : 1;
    await startDocumentChecks(options, kind, batchSize);
    const consumer = createDocumentConsumer(options, kind, cache, batchSize);
    const work = {
      pollingIntervalSeconds: 0.5,
      notifyPollingIntervalSeconds: 1,
      burstWhenBatchFull: true,
      localConcurrency: config.concurrency,
    };
    await boss.work(documentQueues[kind].expand, { ...work, perJobResults: true }, async ([job]) => {
      if (!job) throw new Error("Missing document expansion");
      try {
        await consumer.expand(job);
        return [{ id: job.id, status: "completed" }];
      } catch (error) {
        return [failedDocumentJob(logger, kind, "expansion", job, error)];
      }
    });
    await boss.work(documentQueues[kind].rebuild, { ...work, batchSize, perJobResults: true }, async (jobs) => {
      try {
        return (await consumer.rebuild(jobs)).results;
      } catch (error) {
        return jobs.map((job) => failedDocumentJob(logger, kind, "rebuild", job, error));
      }
    });
  }
}
