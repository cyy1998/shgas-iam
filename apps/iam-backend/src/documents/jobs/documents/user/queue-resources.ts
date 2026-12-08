import {
  USER_DOCUMENT_QUEUE_NAME,
  type UserDocumentJobName,
  type UserDocumentJobPayload,
} from "@backend/documents/core/user/work.types";
import { type BullMqRedisConfig, type CreateJobQueueInput, createJobProducerResources } from "../../index";
import { createUserDocumentJobProducer } from "./job-producer";

export function createUserDocumentQueueResources(options: {
  redis: BullMqRedisConfig;
  defaultJobOptions?: CreateJobQueueInput["defaultJobOptions"];
  logger: { error: (context: { errorType: string }, message: string) => void };
  prefix?: string;
  batchSize?: number;
}) {
  const resources = createJobProducerResources<UserDocumentJobPayload, UserDocumentJobName>({
    name: USER_DOCUMENT_QUEUE_NAME,
    redis: options.redis,
    prefix: options.prefix,
    defaultJobOptions: options.defaultJobOptions,
    onError: (error) => options.logger.error({ errorType: error.name }, "User Document write queue error"),
  });
  const jobProducer = createUserDocumentJobProducer(resources.queue, {
    batchSize: options.batchSize,
    wakeUpTimeoutMs: resources.wakeUpTimeoutMs,
  });
  return {
    queue: resources.queue,
    jobProducer,
    close: resources.close,
  };
}
