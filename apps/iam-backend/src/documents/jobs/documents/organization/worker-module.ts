import {
  createOrganizationDocumentProcessor,
  ORGANIZATION_DOCUMENT_QUEUE_NAME,
  ORGANIZATION_OUTBOX_JOB_NAME,
  ORGANIZATION_REBUILD_JOB_NAME,
  OrganizationOutboxJobPayloadSchema,
  OrganizationRebuildJobPayloadSchema,
} from "@backend/documents/core/organization/worker";
import type { Database } from "@backend/platform/db";
import type { BullMqRedisConfig, CreateJobQueueInput, CreateJobWorkerInput, JobQueue } from "../../index";
import { createJobQueue, createJobWorker } from "../../index";
import { createDocumentWorkerLifecycle } from "../../worker-lifecycle";
import {
  createOrganizationDocumentJobProducer,
  type OrganizationDocumentJobName,
  type OrganizationDocumentJobPayload,
} from "./write-resources";

export const ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY = "organization-document";

export interface OrganizationDocumentWorkerLogger {
  info: (data: Record<string, unknown>, message: string) => void;
  error: (data: Record<string, unknown>, message: string) => void;
}

export interface OrganizationDocumentWorkerHandle {
  close: () => Promise<void>;
  on: ((event: "error", listener: (error: Error) => void) => unknown) &
    ((event: "failed", listener: (job: { id?: string; name: string } | undefined, error: Error) => void) => unknown);
}

export interface CreateOrganizationDocumentWorkerModuleInput {
  db: Database;
  redis: BullMqRedisConfig;
  logger: OrganizationDocumentWorkerLogger;
  clock?: { nowDate: () => Date };
  config: {
    concurrency: number;
    lockDurationMs?: number;
    defaultJobOptions?: CreateJobQueueInput["defaultJobOptions"];
  };
  factories?: {
    createQueue?: (
      input: CreateJobQueueInput,
    ) => JobQueue<OrganizationDocumentJobPayload, unknown, OrganizationDocumentJobName>;
    createWorker?: (
      input: CreateJobWorkerInput<OrganizationDocumentJobPayload, unknown, OrganizationDocumentJobName>,
    ) => OrganizationDocumentWorkerHandle;
  };
}

export function createOrganizationDocumentWorkerModule(input: CreateOrganizationDocumentWorkerModuleInput) {
  const queue = (
    input.factories?.createQueue ?? createJobQueue<OrganizationDocumentJobPayload, unknown, OrganizationDocumentJobName>
  )({
    name: ORGANIZATION_DOCUMENT_QUEUE_NAME,
    redis: input.redis,
    defaultJobOptions: input.config.defaultJobOptions,
  });
  const jobProducer = createOrganizationDocumentJobProducer(queue);
  const processor = createOrganizationDocumentProcessor({ db: input.db, jobProducer, clock: input.clock });

  async function processJob(job: { id?: string; name: string; data: unknown }) {
    let result: unknown;
    if (job.name === ORGANIZATION_OUTBOX_JOB_NAME) {
      result = await processor.processOutbox(OrganizationOutboxJobPayloadSchema.parse(job.data));
    } else if (job.name === ORGANIZATION_REBUILD_JOB_NAME) {
      result = await processor.processRebuild(OrganizationRebuildJobPayloadSchema.parse(job.data));
    } else {
      throw new Error(`Unsupported organization document job name: ${job.name}`);
    }
    input.logger.info({ jobId: job.id, jobName: job.name, result }, "organization document job processed");
    return result;
  }

  const lifecycle = createDocumentWorkerLifecycle<OrganizationDocumentWorkerHandle>({
    documentName: "Organization",
    queue,
    createConsumer() {
      return (
        input.factories?.createWorker ??
        createJobWorker<OrganizationDocumentJobPayload, unknown, OrganizationDocumentJobName>
      )({
        name: ORGANIZATION_DOCUMENT_QUEUE_NAME,
        redis: input.redis,
        concurrency: input.config.concurrency,
        workerOptions:
          input.config.lockDurationMs === undefined ? undefined : { lockDuration: input.config.lockDurationMs },
        processor: processJob,
      });
    },
    attachListeners(worker) {
      worker.on("error", (error) => input.logger.error({ err: error }, "organization document worker error"));
      worker.on("failed", (job, error) =>
        input.logger.error({ err: error, jobId: job?.id, jobName: job?.name }, "organization document job failed"),
      );
    },
  });

  return {
    key: ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY,
    queue,
    processor,
    queueRegistrations: [
      { moduleKey: ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY, queueName: ORGANIZATION_DOCUMENT_QUEUE_NAME, queue },
    ],
    ...lifecycle,
  };
}

export type OrganizationDocumentWorkerModule = ReturnType<typeof createOrganizationDocumentWorkerModule>;
