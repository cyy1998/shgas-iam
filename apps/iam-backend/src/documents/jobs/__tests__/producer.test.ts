import { expect, spyOn, test } from "bun:test";
import Redis from "ioredis";
import { createJobProducerResources, createJobWakeUpProducer } from "../index";

const options = { label: "Document", timeoutErrorName: "DocumentWakeUpTimeoutError" };

const backendError = new Error("backend close failed");
const queueError = new Error("queue close failed");
test.each([
  { scenario: "successful shutdown" },
  { scenario: "failed backend shutdown", backendError },
  { scenario: "failed queue shutdown", queueError },
  { scenario: "failed backend and queue shutdown", backendError, queueError },
])("closes the backend and queue only once after $scenario", async ({ backendError, queueError }) => {
  const connect = spyOn(Redis.prototype, "connect").mockResolvedValue(undefined);
  const resources = createJobProducerResources({
    name: "test-producer",
    redis: { host: "127.0.0.1", port: 6379, db: 0 },
    onError: () => {},
  });
  expect(resources.wakeUpTimeoutMs).toBe(2_000);
  const backend = resources.queue.getBackend();
  const closeBackend = spyOn(backend, "close").mockImplementation(async () => {
    if (backendError) throw backendError;
  });
  const closeQueue = spyOn(resources.queue, "close").mockImplementation(async () => {
    if (queueError) throw queueError;
  });
  async function close() {
    try {
      await resources.close();
    } catch (error) {
      return error;
    }
  }
  try {
    const results = await Promise.all([close(), close()]);
    const failures = [backendError, queueError].filter(Boolean);
    for (const result of results) {
      if (failures.length > 0) {
        expect(result).toBeInstanceOf(AggregateError);
        expect(result).toHaveProperty("errors", failures);
      } else {
        expect(result).toBeUndefined();
      }
    }
    expect(closeBackend).toHaveBeenCalledTimes(1);
    expect(closeBackend).toHaveBeenCalledWith(true);
    expect(closeQueue).toHaveBeenCalledTimes(1);
  } finally {
    closeBackend.mockRestore();
    closeQueue.mockRestore();
    try {
      await backend.close(true);
      await resources.queue.close();
    } finally {
      connect.mockRestore();
    }
  }
});

test("repeated durable work receives distinct random queue identities", async () => {
  const producer = createJobWakeUpProducer<number, "rebuild">({ addBulk: async (jobs) => jobs }, options);
  const first = await producer.enqueue("rebuild", [7]);
  const retry = await producer.enqueue("rebuild", [7]);
  expect(first.enqueued).toBe(1);
  expect(retry.enqueued).toBe(1);
  expect(retry.jobIds[0]).not.toBe(first.jobIds[0]);
});

test("splits transport into at most 500 jobs and preserves payload order and coverage", async () => {
  const batchSizes: number[] = [];
  const observed: number[] = [];
  const producer = createJobWakeUpProducer<number, "rebuild">(
    {
      async addBulk(jobs) {
        batchSizes.push(jobs.length);
        observed.push(...jobs.map(({ data }) => data));
        return jobs;
      },
    },
    options,
  );
  const inputs = Array.from({ length: 1_001 }, (_, index) => index);
  const result = await producer.enqueue("rebuild", inputs);
  expect(result.enqueued).toBe(1_001);
  expect(result.jobIds).toHaveLength(1_001);
  expect(batchSizes).toEqual([500, 500, 1]);
  expect(observed).toEqual(inputs);
});

test("returns acknowledged IDs and falls back to the sent identity for opaque acknowledgments", async () => {
  const sentIds: string[] = [];
  const producer = createJobWakeUpProducer<number, "rebuild">(
    {
      async addBulk(jobs) {
        sentIds.push(...jobs.map(({ opts }) => opts.jobId));
        return [{ id: "acknowledged-id" }, null, {}, { id: 42 }];
      },
    },
    options,
  );
  const result = await producer.enqueue("rebuild", [1, 2, 3, 4]);
  expect(result.jobIds).toEqual(["acknowledged-id", ...sentIds.slice(1)]);
});

test("bounds a wake-up even when the queue never replies", async () => {
  const producer = createJobWakeUpProducer<number, "rebuild">(
    { addBulk: () => new Promise(() => {}) },
    { ...options, wakeUpTimeoutMs: 10 },
  );
  const error = await producer.enqueue("rebuild", [1]).catch((caught: unknown) => caught);
  expect(error).toMatchObject({ name: "DocumentWakeUpTimeoutError", message: "Document queue wake-up timed out" });
});

test("shares one deadline across every transport batch", async () => {
  let elapsed = 0;
  let calls = 0;
  const now = spyOn(performance, "now").mockImplementation(() => elapsed);
  try {
    const producer = createJobWakeUpProducer<number, "rebuild">(
      {
        async addBulk(jobs) {
          calls += 1;
          elapsed += 40;
          return jobs;
        },
      },
      { ...options, wakeUpTimeoutMs: 60 },
    );
    const error = await producer
      .enqueue(
        "rebuild",
        Array.from({ length: 1_001 }, (_, index) => index),
      )
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: "DocumentWakeUpTimeoutError" });
    expect(calls).toBe(2);
  } finally {
    now.mockRestore();
  }
});

test("late successful delivery cannot dispatch another batch after timeout", async () => {
  const reply = Promise.withResolvers<unknown[]>();
  const firstBatch: unknown[] = [];
  let calls = 0;
  const producer = createJobWakeUpProducer<number, "rebuild">(
    {
      addBulk(jobs) {
        calls += 1;
        firstBatch.push(...jobs);
        return reply.promise;
      },
    },
    { ...options, wakeUpTimeoutMs: 10 },
  );
  const error = await producer
    .enqueue(
      "rebuild",
      Array.from({ length: 501 }, (_, index) => index),
    )
    .catch((caught: unknown) => caught);
  expect(error).toMatchObject({ name: "DocumentWakeUpTimeoutError" });
  reply.resolve(firstBatch);
  await reply.promise;
  await Promise.resolve();
  expect(calls).toBe(1);
});

test("observes a dependency rejection received after its caller timed out", async () => {
  const reply = Promise.withResolvers<unknown[]>();
  const producer = createJobWakeUpProducer<number, "rebuild">(
    { addBulk: () => reply.promise },
    { ...options, wakeUpTimeoutMs: 10 },
  );
  const error = await producer.enqueue("rebuild", [1]).catch((caught: unknown) => caught);
  expect(error).toMatchObject({ name: "DocumentWakeUpTimeoutError" });
  reply.reject(new Error("late Redis failure"));
  await Promise.resolve();
  await Promise.resolve();
});

test.each([499, 501])("rejects acknowledgment count %s for a 500-job batch", async (acknowledged) => {
  let calls = 0;
  const producer = createJobWakeUpProducer<number, "rebuild">(
    {
      async addBulk() {
        calls += 1;
        return Array.from({ length: acknowledged });
      },
    },
    options,
  );
  const error = await producer
    .enqueue(
      "rebuild",
      Array.from({ length: 501 }, (_, index) => index),
    )
    .catch((caught: unknown) => caught);
  expect(error).toMatchObject({ message: "Document queue did not acknowledge every wake" });
  expect(calls).toBe(1);
});

test("empty wake-ups never access the queue", async () => {
  let calls = 0;
  const producer = createJobWakeUpProducer<number, "rebuild">(
    {
      async addBulk() {
        calls += 1;
        throw new Error("queue should not be called");
      },
    },
    { ...options, wakeUpTimeoutMs: 10 },
  );
  const result = await producer.enqueue("rebuild", []);
  expect(result).toEqual({ enqueued: 0, jobIds: [] });
  expect(calls).toBe(0);
});

test.each([0, -1, 1.5, Number.POSITIVE_INFINITY, 2_147_483_648])(
  "rejects invalid wake-up timeout %s",
  (wakeUpTimeoutMs) => {
    expect(() => createJobWakeUpProducer({ addBulk: async () => [] }, { ...options, wakeUpTimeoutMs })).toThrow(
      RangeError,
    );
  },
);
