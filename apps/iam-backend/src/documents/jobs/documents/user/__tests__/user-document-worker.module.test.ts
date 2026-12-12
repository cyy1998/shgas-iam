import { describe, expect, mock, test } from "bun:test";
import { USER_DOCUMENT_QUEUE_NAME } from "@backend/documents/core/user/worker";
import { USER_DOCUMENT_WORKER_MODULE_KEY } from "@backend/documents/jobs/options";
import { captureRejection } from "@iam/test-support/assertions";
import { ZodError } from "zod";
import {
  type CreateUserDocumentWorkerModuleInput,
  createUserDocumentJobProcessor,
  createUserDocumentWorkerModule,
} from "../worker-module";

describe("createUserDocumentJobProcessor", () => {
  test("awaits a bounded batch once and leaves individual target recovery to the processor", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const result = { status: "rebuilt", requested: 2, rebuilt: 1, skipped: 1, stale: 0 };
    const processBatch = mock(async () => {
      await gate;
      return result;
    });
    const process = mock(async () => ({ status: "rebuilt" }));
    const processor = createUserDocumentJobProcessor({
      rebuildProcessor: { process, processBatch },
      logger: { info: mock(() => {}), warn: mock(() => {}), error: mock(() => {}) },
    });
    const requests = [1, 2].map((userId) => ({ userId, version: "9007199254740993", reason: "user-updated" }));
    let completed = false;
    const pending = processor({ id: "batch-1", name: "rebuild-user-documents-batch", data: { requests } }).then(
      (value) => {
        completed = true;
        return value;
      },
    );
    await Promise.resolve();
    expect(completed).toBe(false);
    finish();
    const actual = await pending;
    expect(actual).toEqual(result);
    expect(processBatch).toHaveBeenCalledWith(requests);
    expect(process).not.toHaveBeenCalled();
  });

  test("rejects malformed batches before processing and propagates batch failure", async () => {
    const failure = new Error("BatchBuildFailed");
    const processBatch = mock(async () => {
      throw failure;
    });
    const processor = createUserDocumentJobProcessor({
      rebuildProcessor: { process: mock(async () => ({ status: "rebuilt" })), processBatch },
      logger: { info: mock(() => {}), warn: mock(() => {}), error: mock(() => {}) },
    });
    for (const data of [{ requests: [] }, { requests: [{ userId: 1, version: "invalid", reason: "user-updated" }] }]) {
      let error: unknown;
      try {
        await processor({ name: "rebuild-user-documents-batch", data });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ZodError);
    }
    expect(processBatch).not.toHaveBeenCalled();
    let error: unknown;
    try {
      await processor({
        name: "rebuild-user-documents-batch",
        data: { requests: [{ userId: 1, version: "1", reason: "user-updated" }] },
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBe(failure);
  });

  test("batch failure logs exclude exception payloads at both processor and worker boundaries", async () => {
    const canary = "BATCH_DOCUMENT_CONTENT_MUST_NOT_REACH_LOGS";
    const failure = Object.assign(new AggregateError([new Error(canary)], "Batch failed"), {
      command: { args: [canary] },
    });
    const logs: Record<string, unknown>[] = [];
    const logger = {
      info() {},
      warn() {},
      error(fields: Record<string, unknown>) {
        logs.push(fields);
      },
    };
    const job = {
      id: "batch-failure",
      name: "rebuild-user-documents-batch",
      data: { requests: [{ userId: 1, version: "1", reason: "user-updated" }] },
    };
    const processor = createUserDocumentJobProcessor({
      rebuildProcessor: {
        process: mock(async () => ({ status: "rebuilt" })),
        processBatch: mock(async () => {
          throw failure;
        }),
      },
      logger,
    });
    let rejected: unknown;
    try {
      await processor(job);
    } catch (error) {
      rejected = error;
    }
    expect(rejected).toBe(failure);
    let onFailed!: (job: unknown, error: Error) => void;
    const module = createUserDocumentWorkerModule({
      db: {} as never,
      redis: { host: "localhost", port: 6379, db: 0 },
      subjectFactsRedis: { get: async () => null, setex: async () => "OK", del: async () => 0 },
      logger,
      clock: { nowDate: () => new Date("2026-11-02T00:00:00Z") },
      config: { concurrency: 1, rebuildBatchSize: 100, backfillBatchSize: 100 },
      factories: {
        createQueue: (() => ({ name: USER_DOCUMENT_QUEUE_NAME, close: mock(async () => {}) })) as never,
        createWorker: (() => ({
          close: mock(async () => {}),
          on(event: string, listener: typeof onFailed) {
            if (event === "failed") onFailed = listener;
          },
        })) as never,
      },
    });
    try {
      await module.startConsumers();
      onFailed(job, failure);
      expect(logs).toHaveLength(2);
      for (const fields of logs) {
        expect(fields).toMatchObject({ errorType: "AggregateError", jobId: job.id, requested: 1 });
        expect(fields).not.toHaveProperty("err");
      }
      expect(JSON.stringify(logs)).not.toContain(canary);
    } finally {
      await module.close();
    }
  });

  test("parses and delegates the current versioned rebuild job", async () => {
    const process = mock(async () => ({ status: "rebuilt" }));
    const processor = createUserDocumentJobProcessor({
      rebuildProcessor: {
        process,
        processBatch: mock(async () => ({ status: "rebuilt", requested: 0, rebuilt: 0, skipped: 0, stale: 0 })),
      },
      logger: {
        info: mock(() => {}),
        warn: mock(() => {}),
        error: mock(() => {}),
      },
    });

    const result = await processor({
      id: "rebuild-user-document|123|42",
      name: "rebuild-user-document",
      data: {
        userId: 123,
        version: "42",
        reason: "user-updated",
        requestId: "request-42",
        traceId: "trace-42",
      },
    });
    expect(result).toEqual({ status: "rebuilt" });

    expect(process).toHaveBeenCalledWith(
      {
        userId: 123,
        version: "42",
        reason: "user-updated",
        requestId: "request-42",
        traceId: "trace-42",
      },
      { jobId: "rebuild-user-document|123|42" },
    );
  });

  test("rejects unknown jobs and malformed rebuild payloads before delegation", async () => {
    const process = mock(async () => ({ status: "rebuilt" }));
    const processor = createUserDocumentJobProcessor({
      rebuildProcessor: {
        process,
        processBatch: mock(async () => ({ status: "rebuilt", requested: 0, rebuilt: 0, skipped: 0, stale: 0 })),
      },
      logger: {
        info: mock(() => {}),
        warn: mock(() => {}),
        error: mock(() => {}),
      },
    });

    const unknownJob = await captureRejection(
      processor({
        id: "unknown|123|42",
        name: "unknown-job",
        data: {
          userId: 123,
          version: "42",
          reason: "user-updated",
        },
      }),
    );
    expect(unknownJob).toMatchObject({ message: "Unsupported user document job name: unknown-job" });

    const malformed = await captureRejection(
      processor({
        id: "rebuild-user-document|0|invalid",
        name: "rebuild-user-document",
        data: {
          userId: 0,
          version: "invalid",
          reason: "user-updated",
        },
      }),
    );
    expect(malformed).toBeInstanceOf(ZodError);

    expect(process).not.toHaveBeenCalled();
  });

  test("reports the rebuild result in the structured log", async () => {
    const info = mock(() => {});
    const processor = createUserDocumentJobProcessor({
      rebuildProcessor: {
        processBatch: mock(async () => ({ status: "rebuilt", requested: 0, rebuilt: 0, skipped: 0, stale: 0 })),
        process: mock(async () => ({
          status: "rebuilt",
        })),
      },
      logger: {
        info,
        error: mock(() => {}),
        warn: mock(() => {}),
      },
    });

    await processor({
      id: "rebuild-user-document|123|42",
      name: "rebuild-user-document",
      data: {
        userId: 123,
        version: "42",
        reason: "user-updated",
      },
    });

    expect(info).toHaveBeenCalledWith(
      {
        userId: 123,
        version: "42",
        jobId: "rebuild-user-document|123|42",
        jobName: "rebuild-user-document",
        status: "rebuilt",
      },
      "user document rebuild job processed",
    );
  });
});

describe("createUserDocumentWorkerModule", () => {
  function fixture(options: { workerError?: Error; queueError?: Error } = {}) {
    const queue = {
      name: USER_DOCUMENT_QUEUE_NAME,
      add: mock(async (_name: string, _payload: unknown, options: { jobId: string }) => ({ id: options.jobId })),
      close: mock(async () => {
        if (options.queueError) throw options.queueError;
      }),
    };
    const worker = {
      close: mock(async () => {
        if (options.workerError) throw options.workerError;
      }),
      on: mock((_event: string, _listener: (job: unknown) => void) => undefined),
    };
    type CreateQueue = NonNullable<NonNullable<CreateUserDocumentWorkerModuleInput["factories"]>["createQueue"]>;
    const createQueue = mock((_input: Parameters<CreateQueue>[0]) => queue);
    type CreateWorker = NonNullable<NonNullable<CreateUserDocumentWorkerModuleInput["factories"]>["createWorker"]>;
    const createWorker = mock((_input: Parameters<CreateWorker>[0]) => worker);
    const info = mock(() => {});
    const module = createUserDocumentWorkerModule({
      db: {} as never,
      redis: { host: "localhost", port: 6379, db: 0 },
      subjectFactsRedis: { get: async () => null, setex: async () => "OK", del: async () => 0 },
      logger: {
        info,
        warn: mock(() => {}),
        error: mock(() => {}),
      },
      clock: { nowDate: () => new Date("2026-07-01T00:00:00.000Z") },
      config: {
        concurrency: 4,
        rebuildBatchSize: 25,
        backfillBatchSize: 200,
        lockDurationMs: 12_000,
        defaultJobOptions: {
          attempts: 6,
          backoff: { type: "exponential", delay: 250 },
          removeOnComplete: 0,
          removeOnFail: 200,
        },
      },
      factories: {
        createQueue: createQueue as never,
        createWorker: createWorker as never,
      },
    });
    return { module, queue, worker, createQueue, createWorker, info };
  }

  test("registers queue metadata and starts/closes the BullMQ worker lifecycle", async () => {
    const { module, queue, worker, createQueue, createWorker, info } = fixture();

    expect(module.key).toBe(USER_DOCUMENT_WORKER_MODULE_KEY);
    expect(module.queueRegistrations).toEqual([
      {
        moduleKey: USER_DOCUMENT_WORKER_MODULE_KEY,
        queueName: USER_DOCUMENT_QUEUE_NAME,
        queue: queue as never,
      },
    ]);

    await module.startConsumers();
    await module.startConsumers();

    expect(createWorker).toHaveBeenCalledTimes(1);
    const workerInput = createWorker.mock.calls[0]?.[0];
    expect(workerInput).toMatchObject({
      name: USER_DOCUMENT_QUEUE_NAME,
      concurrency: 4,
      workerOptions: { lockDuration: 12_000 },
    });
    expect(createQueue.mock.calls[0]?.[0].defaultJobOptions).toEqual({
      attempts: 6,
      backoff: { type: "exponential", delay: 250 },
      removeOnComplete: 0,
      removeOnFail: 200,
    });
    expect(worker.on).toHaveBeenCalledWith("completed", expect.any(Function));
    expect(worker.on).toHaveBeenCalledWith("failed", expect.any(Function));

    const completedListener = worker.on.mock.calls.find(([event]) => event === "completed")?.[1];
    completedListener?.({
      id: "rebuild-user-document|123|42",
      name: "rebuild-user-document",
      data: {
        userId: 123,
        version: "42",
        reason: "user-updated",
      },
      returnvalue: {
        status: "rebuilt",
      },
    });

    expect(info).toHaveBeenCalledWith(
      {
        jobId: "rebuild-user-document|123|42",
        jobName: "rebuild-user-document",
        status: "rebuilt",
        userId: 123,
        version: "42",
      },
      "user document job completed",
    );

    await module.close();
    await module.close();
    let failure: unknown;
    try {
      await module.startConsumers();
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(Error);
    expect(createWorker).toHaveBeenCalledTimes(1);
    expect(worker.close).toHaveBeenCalledTimes(1);
    expect(queue.close).toHaveBeenCalledTimes(1);
  });

  const workerError = new Error("worker close failed");
  const queueError = new Error("queue close failed");
  test.each([
    { resource: "worker", workerError },
    { resource: "queue", queueError },
    { resource: "worker and queue", workerError, queueError },
  ])("closes both resources once when $resource shutdown fails", async ({ workerError, queueError }) => {
    const { module, queue, worker } = fixture({ workerError, queueError });
    await module.startConsumers();

    async function close() {
      try {
        await module.close();
      } catch (error) {
        return error;
      }
    }
    const results = await Promise.all([close(), close()]);

    for (const result of results) {
      expect(result).toBeInstanceOf(AggregateError);
      expect(result).toHaveProperty("errors", [workerError, queueError].filter(Boolean));
    }
    expect(worker.close).toHaveBeenCalledTimes(1);
    expect(queue.close).toHaveBeenCalledTimes(1);
  });
});
