import { expect, test } from "bun:test";
import { captureRejection, createDeferredLatch, expectRejection, releaseTogether } from "@iam/test-support/assertions";
import { createFakeClock, createFakeRandom, createMemoryPinoLogger, createMockLogger } from "@iam/test-support/fakes";

test("checks the original rejection and fails when the operation succeeds", async () => {
  const original = new Error("operation failed");
  await expectRejection(Promise.reject(original), (error) => expect(error).toBe(original));

  const failure = await captureRejection(captureRejection(Promise.resolve()));
  expect(failure).toEqual(new Error("Expected the operation to reject"));
});

test("a latch holds work until release and is open for later waiters", async () => {
  const latch = createDeferredLatch();
  let released = false;
  const pending = latch.wait().then(() => {
    released = true;
  });
  await Promise.resolve();
  expect(released).toBe(false);
  latch.release();
  await pending;
  expect(released).toBe(true);
  await latch.wait();
});

test("releases operations that depend on one another and preserves result order", async () => {
  const latch = createDeferredLatch();
  const pending = releaseTogether([
    async () => {
      await latch.wait();
      return "first";
    },
    () => {
      latch.release();
      return "second";
    },
  ]);
  const values = await pending;
  expect(values).toEqual(["first", "second"]);
});

test("records mock calls from parent and child Pino loggers", () => {
  const { calls, logger } = createMockLogger();
  logger.debug("parent");
  logger.child({ component: "test" }).warn({ count: 1 }, "child");
  expect(calls).toEqual([
    { level: 20, args: ["parent"] },
    { level: 40, args: [{ count: 1 }, "child"] },
  ]);
});

test("captures Pino JSON with child bindings, level filtering and runtime redaction", () => {
  const { logger, records } = createMemoryPinoLogger();
  logger.debug("filtered");
  logger.child({ component: "test" }).info({ input: { password: "secret" } }, "visible");
  expect(records).toEqual([
    expect.objectContaining({ component: "test", input: { password: "[REDACTED]" }, msg: "visible" }),
  ]);
});

test("advances both clock representations without modifying dates already returned", () => {
  const clock = createFakeClock(1000);
  const before = clock.nowDate();
  clock.advance(50);
  expect([before.getTime(), clock.now(), clock.nowDate().getTime()]).toEqual([1000, 1050, 1050]);
});

test("produces deterministic random values with the requested lengths", () => {
  const random = createFakeRandom();
  expect(random.uuid()).toBe(createFakeRandom().uuid());
  expect(random.integer(10, 25)).toBe(10);
  expect(random.password(10)).toBe("Rand1234Ra");
  expect(random.bytes(3)).toEqual(new Uint8Array(3));
});
