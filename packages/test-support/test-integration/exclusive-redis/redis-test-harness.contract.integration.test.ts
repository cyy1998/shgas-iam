import { describe, expect, test } from "bun:test";
import { captureRejection, createDeferredLatch } from "@iam/test-support/assertions";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import {
  closeRedisTestClient,
  createExclusiveRedisTestHarness,
  openOwnedRedisClient,
  requireDedicatedRedisTestUrl,
  resetRedisTestDatabase,
  runWithOwnedTestResources,
  seedRedisTestSentinels,
  seedVersionedRedisKeys,
} from "@iam/test-support/external-test-resources";
import Redis from "ioredis";

test("closing one scope preserves another until the case reset stops every scope", async () => {
  await runWithOwnedTestResources(async ({ registerCleanup }) => {
    const harness = createExclusiveRedisTestHarness({
      environment: process.env,
      name: "IAM_TEST_REDIS_URL",
    });
    registerCleanup(harness.close);
    const first = await harness.openScope("first", ["writer", "reader"]);
    const second = await harness.openScope("second", ["writer", "reader"]);
    const key = `${first.keyPrefix}fixture-data`;
    await first.clients.writer.set(key, "present", "PX", 30_000);
    const ttl = await first.clients.writer.pttl(key);
    expect(ttl).toBeGreaterThan(0);
    await first.close();
    const data = await second.clients.reader.get(key);
    expect(data).toBe("present");
    await harness.reset();
    expect([
      first.clients.writer.status,
      first.clients.reader.status,
      second.clients.writer.status,
      second.clients.reader.status,
    ]).toEqual(["end", "end", "end", "end"]);
    const nextCase = await harness.openScope("next", ["reader"]);
    const remaining = await nextCase.clients.reader.dbsize();
    expect(remaining).toBe(0);
  });
});

test("resets on demand after stopping an externally registered client and executor", async () => {
  await runWithOwnedTestResources(async ({ registerCleanup }) => {
    const harness = createExclusiveRedisTestHarness();
    registerCleanup(harness.close);
    const writer = await openOwnedRedisClient({ registerCleanup }, harness.url);
    await writer.set("on-demand-data", "present");

    await harness.reset(true);
    const dataBeforeStop = await writer.get("on-demand-data");
    expect(dataBeforeStop).toBe("present");

    harness.registerClient(writer);
    let dataAtStop: string | null | undefined;
    harness.registerStopExecutor(async () => {
      dataAtStop = await writer.get("on-demand-data");
    });
    await harness.reset(true);

    expect(dataAtStop).toBe("present");
    expect(writer.status).toBe("end");
    const next = await harness.openScope("next", ["reader"]);
    const remaining = await next.clients.reader.dbsize();
    expect(remaining).toBe(0);
  });
});

test.each(["reset", "close"] as const)("rejects new executors while %s is stopping registered ones", async (method) => {
  await runWithOwnedTestResources(async ({ registerCleanup }) => {
    const harness = createExclusiveRedisTestHarness();
    registerCleanup(harness.close);
    const scope = await harness.openScope("active", ["writer"]);
    const outsideClient = new Redis(harness.url, { lazyConnect: true });
    registerCleanup(() => closeRedisTestClient(outsideClient));

    const enteredStop = createDeferredLatch();
    const resumeStop = createDeferredLatch();
    harness.registerStopExecutor(async () => {
      enteredStop.release();
      await resumeStop.wait();
    });

    const cleaning = harness[method]();
    try {
      await enteredStop.wait();
      expect(() => harness.registerStopExecutor(() => {})).toThrow("cleanup is in progress");
      expect(() => harness.registerClient(outsideClient)).toThrow("cleanup is in progress");
      const refusedScope = await captureRejection(harness.openScope("late", ["writer"]));
      expect(refusedScope).toEqual(new Error("Exclusive Redis test harness cleanup is in progress"));
    } finally {
      resumeStop.release();
      await cleaning;
    }

    expect(scope.clients.writer.status).toBe("end");
    const next = await harness.openScope("next", ["reader"]);
    const pong = await next.clients.reader.ping();
    expect(pong).toBe("PONG");
  });
});

test("closing executors preserves the Redis database for a later explicit reset", async () => {
  await runWithOwnedTestResources(async ({ registerCleanup }) => {
    const harness = createExclusiveRedisTestHarness();
    registerCleanup(harness.close);
    const first = await harness.openScope("first", ["writer"]);
    await first.clients.writer.set("close-only-data", "present");
    await harness.close();
    expect(first.clients.writer.status).toBe("end");

    const second = await harness.openScope("second", ["reader"]);
    const data = await second.clients.reader.get("close-only-data");
    expect(data).toBe("present");
    await harness.reset();
  });
});

test("a failed executor stop preserves the data until that executor can be stopped", async () => {
  await runWithOwnedTestResources(async (lifecycle) => {
    const writer = await openOwnedRedisClient(lifecycle);
    const stopFailure = new Error("executor is still active");
    await writer.set("active-executor-data", "present");
    const caught = await captureRejection(
      resetRedisTestDatabase([
        () => {
          throw stopFailure;
        },
      ]),
    );
    const data = await writer.get("active-executor-data");
    expect(caught instanceof AggregateError ? caught.errors : []).toEqual([stopFailure]);
    expect(data).toBe("present");
    await resetRedisTestDatabase([() => closeRedisTestClient(writer)]);
  });
});

test("reports a denied FLUSHDB after stopping the executor and preserves its data", async () => {
  await runWithOwnedTestResources(async ({ registerCleanup }) => {
    const url = requireDedicatedRedisTestUrl();
    const restrictedUrl = new URL(url);
    const username = `iam-test-flush-denied-${crypto.randomUUID()}`;
    const password = crypto.randomUUID();
    restrictedUrl.username = username;
    restrictedUrl.password = password;
    const admin = await openOwnedRedisClient({ registerCleanup }, url);
    registerCleanup(async () => {
      await admin.acl("DELUSER", username);
    });
    await admin.acl("SETUSER", username, "on", `>${password}`, "+select", "+info", "+ping", "+quit");

    const writer = await openOwnedRedisClient({ registerCleanup }, url);
    const key = `flush-denied-data:${crypto.randomUUID()}`;
    registerCleanup(async () => {
      await admin.del(key);
    });
    await writer.set(key, "present");

    let statusAtReset: string | undefined;
    const caught = await captureRejection(
      resetRedisTestDatabase([() => closeRedisTestClient(writer)], () => {
        statusAtReset = writer.status;
        return restrictedUrl.href;
      }),
    );
    const data = await admin.get(key);
    expect(statusAtReset).toBe("end");
    expect(caught).toHaveProperty("message", expect.stringMatching(/NOPERM.*\bflushdb\b/i));
    expect(data).toBe("present");
  });
});

describe("Bun Redis hooks", () => {
  const getHarness = useExclusiveRedisTestHarness();
  let previousClient: Redis;

  test("seeds keys of different Redis types and registers its writer for case cleanup", async () => {
    const harness = getHarness();
    const writer = await openOwnedRedisClient({ registerCleanup: harness.registerStopExecutor }, harness.url);
    previousClient = writer;
    const keys = await seedVersionedRedisKeys(writer, "maintenance");
    const types = await Promise.all(keys.map((key) => writer.type(key)));
    expect(keys).toEqual([
      expect.stringMatching(/^maintenance:v0:legacy:/),
      expect.stringMatching(/^maintenance:v2:future:/),
      expect.stringMatching(/^maintenance:unversioned:/),
      expect.stringMatching(/^maintenance:v9:queue:/),
      expect.stringMatching(/^maintenance:v3:members:/),
      expect.stringMatching(/^maintenance:v4:events:/),
    ]);
    expect(types).toEqual(["string", "hash", "zset", "list", "set", "stream"]);

    const sentinels = await seedRedisTestSentinels(writer, ["unrelated:", "other:"]);
    const values = await writer.mget(...sentinels);
    const ttls = await Promise.all(sentinels.map((key) => writer.pttl(key)));
    expect(sentinels).toEqual([expect.stringMatching(/^unrelated:/), expect.stringMatching(/^other:/)]);
    expect(values).toEqual(["sensitive-fixture", "sensitive-fixture"]);
    expect(ttls.every((ttl) => ttl > 0)).toBe(true);
  });

  test("closes the previous case's client and starts with an empty database", async () => {
    const { clients } = await getHarness().openScope("next", ["reader"]);
    const remaining = await clients.reader.dbsize();
    expect(previousClient?.status).toBe("end");
    expect(remaining).toBe(0);
  });
});
