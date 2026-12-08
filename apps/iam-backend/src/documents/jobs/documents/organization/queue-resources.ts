import { ORGANIZATION_DOCUMENT_QUEUE_NAME } from "@backend/documents/core/organization/worker";
import type { BullMqRedisConfig, CreateBullMqConnectionOptions, CreateJobQueueInput } from "../../index";
import { createJobProducerResources } from "../../index";
import { createOrganizationDocumentJobProducer } from "./job-producer";

export function createOrganizationDocumentQueueResources(options: {
  redis: BullMqRedisConfig;
  defaultJobOptions?: CreateJobQueueInput["defaultJobOptions"];
  logger: { error: (context: { err: unknown }, message: string) => void };
  prefix?: string;
  wakeUpTimeoutMs?: number;
  retryStrategy?: CreateBullMqConnectionOptions["retryStrategy"];
}) {
  const resources = createJobProducerResources({
    name: ORGANIZATION_DOCUMENT_QUEUE_NAME,
    redis: options.redis,
    prefix: options.prefix,
    defaultJobOptions: options.defaultJobOptions,
    wakeUpTimeoutMs: options.wakeUpTimeoutMs,
    retryStrategy: options.retryStrategy,
    onError: (error) => options.logger.error({ err: error }, "organization document write queue error"),
  });
  const jobProducer = createOrganizationDocumentJobProducer(resources.queue, {
    wakeUpTimeoutMs: resources.wakeUpTimeoutMs,
  });
  return {
    queue: resources.queue,
    jobProducer,
    close: resources.close,
  };
}
