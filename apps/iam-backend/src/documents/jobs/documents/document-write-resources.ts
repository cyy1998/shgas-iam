import type { SourceTx } from "@backend/platform/unit-of-work";
import {
  type BullMqRedisConfig,
  type CreateBullMqConnectionOptions,
  type CreateJobQueueInput,
  createJobProducerResources,
  type JobWakeUpQueuePort,
} from "../index";

export interface DocumentWriteResourcesOptions {
  redis: BullMqRedisConfig;
  defaultJobOptions?: CreateJobQueueInput["defaultJobOptions"];
  logger: { error: (context: { errorType: string }, message: string) => void };
  prefix?: string;
  wakeUpTimeoutMs?: number;
  retryStrategy?: CreateBullMqConnectionOptions["retryStrategy"];
  clock?: DocumentClock;
}

interface DocumentClock {
  nowDate: () => Date;
}

type CreateDocumentInvalidation<Producer, Change> = (input: {
  db: SourceTx["db"];
  lifecycle: SourceTx;
  jobProducer: Producer;
  clock: DocumentClock;
}) => { recordChanges: (changes: readonly Change[]) => Promise<void> };

export function createDocumentRecorder<Producer, Change>(
  { jobProducer, clock = { nowDate: () => new Date() } }: { jobProducer: Producer; clock?: DocumentClock },
  createInvalidation: CreateDocumentInvalidation<Producer, Change>,
) {
  return (tx: SourceTx, changes: readonly Change[]) =>
    createInvalidation({ db: tx.db, lifecycle: tx, jobProducer, clock }).recordChanges(changes);
}

export function createDocumentWriteResources<Data, Name extends string, Producer, Change>(
  options: DocumentWriteResourcesOptions,
  config: {
    name: string;
    errorMessage: string;
    createJobProducer: (queue: JobWakeUpQueuePort<Data, Name>, wakeUpTimeoutMs: number) => Producer;
    createInvalidation: CreateDocumentInvalidation<Producer, Change>;
  },
) {
  const { queue, wakeUpTimeoutMs, close } = createJobProducerResources<Data, Name>({
    name: config.name,
    redis: options.redis,
    prefix: options.prefix,
    defaultJobOptions: options.defaultJobOptions,
    wakeUpTimeoutMs: options.wakeUpTimeoutMs,
    retryStrategy: options.retryStrategy,
    onError: (error) => options.logger.error({ errorType: error.name }, config.errorMessage),
  });
  const jobProducer = config.createJobProducer(queue, wakeUpTimeoutMs);
  return {
    queue,
    close,
    jobProducer,
    recordChanges: createDocumentRecorder({ jobProducer, clock: options.clock }, config.createInvalidation),
  };
}
