import { startDocumentQueue } from "@backend/documents/jobs";
import { startDocumentWorkers } from "@backend/documents/jobs/worker";
import type { Database } from "@backend/platform/db";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { createRuntimeClock } from "@backend/platform/runtime/runtime-primitives";
import { requireDedicatedRedisTestUrl } from "@iam/test-support/external-test-resources";
import Redis from "ioredis";

export async function createOpsDocumentWorker(
  { db, databaseUrl }: { db: Database; databaseUrl: string },
  stopExecutors: Array<() => Promise<void> | void>,
  redis?: Redis,
) {
  const logger = createLogger({ nodeEnv: "test", logLevel: "silent", sourceApp: LoggerSourceApp.Worker });
  const boss = await startDocumentQueue({ databaseUrl, logger });
  const subjectFactsRedis = redis ?? new Redis(requireDedicatedRedisTestUrl(), { lazyConnect: true });
  if (!redis) stopExecutors.push(() => subjectFactsRedis.disconnect());
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= boss.stop({ graceful: true }));
  stopExecutors.push(close);
  return {
    boss,
    close,
    startConsumers: (kind: "user" | "organization") =>
      startDocumentWorkers({
        boss,
        db,
        logger,
        clock: createRuntimeClock(),
        subjectFactsRedis,
        ...(kind === "user" ? { user: { concurrency: 1, rebuildBatchSize: 3 } } : { organization: { concurrency: 2 } }),
      }),
  };
}
