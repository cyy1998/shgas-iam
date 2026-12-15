import { setTimeout as sleep } from "node:timers/promises";
import { closeMaintenanceResources } from "@backend/platform/runtime/maintenance";
import { ORGANIZATION_DOCUMENT_QUEUE_NAME } from "../../core/organization/work.types";
import { USER_DOCUMENT_QUEUE_NAME } from "../../core/user/work.types";
import type { BullMqRedisConfig } from "../connection";
import { createJobQueue, type JobQueue } from "../queue";

const pendingStates = ["waiting", "active", "delayed", "prioritized", "waiting-children"] as const;

interface DocumentFailures {
  userDocumentFailed: number;
  organizationDocumentFailed: number;
}

export class DocumentBackfillDrainFailedError extends Error {
  constructor(readonly report: DocumentFailures) {
    super("Document backfill jobs failed");
  }
}

async function counts(queue: JobQueue) {
  const result = await queue.getJobCounts(...pendingStates, "failed");
  return {
    pending: pendingStates.reduce((total, state) => total + (result[state] ?? 0), 0),
    failed: result.failed ?? 0,
  };
}

async function closeQueue(queue: JobQueue) {
  try {
    // A silent Redis socket can block QUIT as well as the outstanding count.
    await queue.getBackend().close(true);
  } finally {
    await queue.close();
  }
}

export function createDocumentBackfillDrainProbe({
  redis,
  pollIntervalMs = 2_000,
}: {
  redis: BullMqRedisConfig;
  pollIntervalMs?: number;
}) {
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 100 || pollIntervalMs > 60_000) {
    throw new RangeError("pollIntervalMs must be between 100 and 60000");
  }
  function open(name: string) {
    return createJobQueue({
      name,
      redis,
      connectionOptions: {
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
        connectTimeout: 5_000,
        socketTimeout: 5_000,
      },
    });
  }
  const users = open(USER_DOCUMENT_QUEUE_NAME);
  const organizations = open(ORGANIZATION_DOCUMENT_QUEUE_NAME);
  let closing: Promise<void> | undefined;

  async function baseline(): Promise<DocumentFailures> {
    const [userDocumentFailed, organizationDocumentFailed] = await Promise.all([
      users.getFailedCount(),
      organizations.getFailedCount(),
    ]);
    return { userDocumentFailed, organizationDocumentFailed };
  }

  async function waitUntilDrained(options: { signal?: AbortSignal; baseline?: DocumentFailures } = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const initial = options.baseline ?? (await baseline());
    for (;;) {
      signal?.throwIfAborted();
      const [user, organization] = await Promise.all([counts(users), counts(organizations)]);
      if (!user.pending && !organization.pending) {
        const report = {
          userDocumentFailed: Math.max(0, user.failed - initial.userDocumentFailed),
          organizationDocumentFailed: Math.max(0, organization.failed - initial.organizationDocumentFailed),
        };
        if (report.userDocumentFailed || report.organizationDocumentFailed) {
          throw new DocumentBackfillDrainFailedError(report);
        }
        return report;
      }
      await sleep(pollIntervalMs, undefined, { signal });
    }
  }

  return {
    baseline,
    waitUntilDrained,
    close() {
      closing ??= closeMaintenanceResources([closeQueue(users), closeQueue(organizations)]);
      return closing;
    },
  };
}
