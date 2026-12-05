import { expect, test } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
import { parseRedisValueWithTime } from "../atomic-state-scripts";
import { createFixedWindowCounter, parseFixedWindowCounterConfig } from "../fixed-window-counter";

test("defaults and validates fixed-window configuration", () => {
  expect(parseFixedWindowCounterConfig({ namespace: "iam:example" })).toEqual({
    namespace: "iam:example",
    limit: 5,
    windowSeconds: 60,
  });
  expect(() => parseFixedWindowCounterConfig({ namespace: "a b" })).toThrow();
  expect(() => parseFixedWindowCounterConfig({ namespace: "iam", limit: 0 })).toThrow();
  expect(() => parseFixedWindowCounterConfig({ namespace: "iam", windowSeconds: 1.1 })).toThrow();
});

test("uses Redis to check the threshold and sends one atomic increment with the window", async () => {
  const operations: Array<{ script: string; keys: number; args: string[] }> = [];
  const replies: unknown[] = ["2", "3", 28, "28", 4, 1];
  const counter = createFixedWindowCounter(
    {
      async eval(script, keys, ...args) {
        operations.push({ script, keys, args });
        return replies.shift();
      },
    },
    { limit: 3, windowSeconds: 45 },
  );
  const key = "failure-count";
  expect(await counter.isAtLimit(key)).toBe(false);
  expect(await counter.isAtLimit(key)).toBe(true);
  expect(await counter.retryAfterSeconds(key)).toBe(28);
  const invalidReply = await captureRejection(counter.retryAfterSeconds(key));
  expect(invalidReply).toBeInstanceOf(Error);
  await counter.increment(key);
  await counter.clear(key);

  expect(operations).toEqual([
    { script: expect.stringContaining("'GET'"), keys: 1, args: [key] },
    { script: expect.stringContaining("'GET'"), keys: 1, args: [key] },
    { script: expect.stringContaining("'TTL'"), keys: 1, args: [key, "3"] },
    { script: expect.stringContaining("'TTL'"), keys: 1, args: [key, "3"] },
    { script: expect.stringContaining("if count == 1 then redis.call('EXPIRE'"), keys: 1, args: [key, "45"] },
    { script: expect.stringContaining("'DEL'"), keys: 1, args: [key] },
  ]);
});

test("parses a Redis state response without conflating missing and malformed values", () => {
  expect(parseRedisValueWithTime(null)).toBeNull();
  expect(parseRedisValueWithTime(["payload", 1700000000000])).toEqual(["payload", 1700000000000]);
  expect(() => parseRedisValueWithTime(["payload", "1700000000000"])).toThrow();
});
