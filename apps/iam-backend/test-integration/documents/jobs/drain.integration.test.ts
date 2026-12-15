import { afterAll, beforeEach, expect, test } from "bun:test";
import {
  createDocumentBackfillDrainProbe,
  DocumentBackfillDrainFailedError,
} from "@backend/documents/jobs/documents/drain";
import { createJobQueue, createJobWorker } from "@backend/documents/jobs/queue";
import { captureRejection } from "@iam/test-support/assertions";
import { createExclusiveRedisTestHarness, parseDedicatedRedisTestUrl } from "@iam/test-support/external-test-resources";

const redis = createExclusiveRedisTestHarness();
const config = parseDedicatedRedisTestUrl({ name: "IAM_TEST_REDIS_URL", value: redis.url });
const empty = { userDocumentFailed: 0, organizationDocumentFailed: 0 };

beforeEach(() => redis.reset());
afterAll(() => redis.close());

test("未消费的用户回填任务阻塞等待，取消后可在队列清空时重新核验", async () => {
  const probe = createDocumentBackfillDrainProbe({ redis: config, pollIntervalMs: 100 });
  const queue = createJobQueue({ name: "user-document", redis: config });
  try {
    const job = await queue.add("rebuild", { marker: true });
    const signal = AbortSignal.timeout(500);
    const failure = await captureRejection(probe.waitUntilDrained({ signal }));
    expect(signal.aborted).toBe(true);
    expect(failure).toBeInstanceOf(Error);
    await job.remove();
    expect(await probe.waitUntilDrained({ signal: AbortSignal.timeout(5_000) })).toEqual(empty);
  } finally {
    await queue.close();
    await probe.close();
  }
}, 15_000);

test("历史失败不阻断，本次入队期间已经失败的组织任务计入增量", async () => {
  const probe = createDocumentBackfillDrainProbe({ redis: config, pollIntervalMs: 100 });
  const name = "organization-document";
  const queue = createJobQueue({ name, redis: config });
  const worker = createJobWorker({
    name,
    redis: config,
    concurrency: 1,
    processor: async () => {
      throw new Error("test failure");
    },
  });
  async function failJob() {
    const failed = new Promise<void>((resolve) => worker.once("failed", () => resolve()));
    await queue.add("rebuild", {}, { attempts: 1 });
    await failed;
  }
  try {
    await failJob();
    expect(await probe.waitUntilDrained()).toEqual(empty);
    const baseline = await probe.baseline();
    await failJob();
    const failure = await captureRejection(probe.waitUntilDrained({ baseline, signal: AbortSignal.timeout(5_000) }));
    expect(failure).toBeInstanceOf(DocumentBackfillDrainFailedError);
    expect(failure).toMatchObject({ report: { userDocumentFailed: 0, organizationDocumentFailed: 1 } });
  } finally {
    await worker.close();
    await queue.close();
    await probe.close();
  }
}, 15_000);
