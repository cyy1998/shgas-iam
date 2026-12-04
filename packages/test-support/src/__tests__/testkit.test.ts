import { expect, test } from "bun:test";
import { captureRejection, createDeferredLatch, expectRejection, releaseTogether } from "@iam/test-support/assertions";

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
