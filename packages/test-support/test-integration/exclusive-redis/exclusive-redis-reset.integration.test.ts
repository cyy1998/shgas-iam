import { expect, test } from "bun:test";
import {
  closeRedisTestClient,
  requireDedicatedRedisTestUrl,
  resetRedisTestDatabase,
  runWithOwnedTestResources,
} from "@iam/test-support/external-test-resources";
import Redis from "ioredis";

async function connection(url = requireDedicatedRedisTestUrl()) {
  const redis = new Redis(url, { lazyConnect: true, enableOfflineQueue: false, retryStrategy: () => null });
  try {
    await redis.connect();
    return redis;
  } catch (error) {
    redis.disconnect();
    throw error;
  }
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

test("reports a denied FLUSHDB after stopping the executor and preserves its data", async () => {
  await runWithOwnedTestResources(async ({ registerCleanup }) => {
    const url = requireDedicatedRedisTestUrl();
    const restrictedUrl = new URL(url);
    const username = `iam-test-flush-denied-${crypto.randomUUID()}`;
    const password = crypto.randomUUID();
    restrictedUrl.username = username;
    restrictedUrl.password = password;
    const admin = await connection(url);
    registerCleanup(() => closeRedisTestClient(admin));
    registerCleanup(async () => {
      await admin.acl("DELUSER", username);
    });
    await admin.acl("SETUSER", username, "on", `>${password}`, "+select", "+info", "+ping", "+quit");

    const probe = await connection(restrictedUrl.href);
    registerCleanup(() => closeRedisTestClient(probe));
    const pong = await probe.ping();
    expect(pong).toBe("PONG");
    await closeRedisTestClient(probe);

    const writer = await connection(url);
    registerCleanup(() => closeRedisTestClient(writer));
    const key = `flush-denied-data:${crypto.randomUUID()}`;
    registerCleanup(async () => {
      await admin.del(key);
    });
    await writer.set(key, "present");

    let statusAtReset: string | undefined;
    let caught: unknown;
    try {
      await resetRedisTestDatabase([() => closeRedisTestClient(writer)], () => {
        statusAtReset = writer.status;
        return restrictedUrl.href;
      });
    } catch (error) {
      caught = error;
    }
    const data = await admin.get(key);
    expect(statusAtReset).toBe("end");
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/NOPERM.*\bflushdb\b/i);
    expect(data).toBe("present");
  });
});
