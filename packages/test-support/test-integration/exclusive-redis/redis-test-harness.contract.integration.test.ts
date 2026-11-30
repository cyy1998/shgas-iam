import { expect, test } from "bun:test";
import {
  closeRedisTestClient,
  createExclusiveRedisTestHarness,
  runWithOwnedTestResources,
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
    await first.clients.writer.set(key, "present");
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
    const writer = new Redis(harness.url, { lazyConnect: true, retryStrategy: () => null });
    registerCleanup(() => closeRedisTestClient(writer));
    await writer.connect();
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

    const enteredStop = Promise.withResolvers<void>();
    const resumeStop = Promise.withResolvers<void>();
    harness.registerStopExecutor(async () => {
      enteredStop.resolve();
      await resumeStop.promise;
    });

    const cleaning = harness[method]();
    try {
      await enteredStop.promise;
      expect(() => harness.registerStopExecutor(() => {})).toThrow("cleanup is in progress");
      expect(() => harness.registerClient(outsideClient)).toThrow("cleanup is in progress");
      let refusedScope: unknown;
      try {
        const lateScope = await harness.openScope("late", ["writer"]);
        registerCleanup(lateScope.close);
      } catch (error) {
        refusedScope = error;
      }
      expect(refusedScope).toBeInstanceOf(Error);
      expect((refusedScope as Error).message).toContain("cleanup is in progress");
    } finally {
      resumeStop.resolve();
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
