import { expect, test } from "bun:test";
import {
  closeRedisTestClient,
  requireDedicatedRedisTestUrl,
  resetRedisTestDatabase,
} from "@iam/test-support/external-test-resources";
import Redis from "ioredis";

async function connection() {
  const url = process.env.IAM_TEST_REDIS_URL;
  if (!url) throw new Error("Managed Test Support Redis URL is required");
  const redis = new Redis(url, { lazyConnect: true, enableOfflineQueue: false, retryStrategy: () => null });
  await redis.connect();
  return redis;
}

test("stops the case connection and resets unexpired data before the next case starts", async () => {
  const writer = await connection();
  try {
    await writer.set("fixture-data", "present");
    await writer.set("fixture-lock", "present", "PX", 30_000);
    const remainingLockMs = await writer.pttl("fixture-lock");
    expect(remainingLockMs).toBeGreaterThan(0);
    await resetRedisTestDatabase([() => writer.quit()]);
    const nextCase = await connection();
    try {
      const size = await nextCase.dbsize();
      expect(size).toBe(0);
    } finally {
      await nextCase.quit();
    }
  } finally {
    writer.disconnect();
  }
});

test("a failed executor stop preserves the data until that executor can be stopped", async () => {
  const writer = await connection();
  const stopFailure = new Error("executor is still active");
  let caught: unknown;
  try {
    await writer.set("active-executor-data", "present");
    try {
      await resetRedisTestDatabase([
        () => {
          throw stopFailure;
        },
      ]);
    } catch (error) {
      caught = error;
    }
    const data = await writer.get("active-executor-data");
    expect(caught instanceof AggregateError ? caught.errors : []).toEqual([stopFailure]);
    expect(data).toBe("present");
    await resetRedisTestDatabase([() => writer.quit()]);
  } finally {
    writer.disconnect();
  }
});

test("a failed Redis reset connection is reported after the executor has stopped", async () => {
  const unavailableControlUrl = new URL(requireDedicatedRedisTestUrl());
  unavailableControlUrl.username = `iam-test-disabled-${crypto.randomUUID()}`;
  unavailableControlUrl.password = "unused-test-password";
  const writer = await connection();
  let statusAtReset: string | undefined;
  let caught: unknown;
  try {
    try {
      await resetRedisTestDatabase([() => closeRedisTestClient(writer)], () => {
        statusAtReset = writer.status;
        return unavailableControlUrl.href;
      });
    } catch (error) {
      caught = error;
    }
    expect(statusAtReset).toBe("end");
    expect(caught).toBeInstanceOf(Error);
  } finally {
    writer.disconnect();
  }
});
