import { expect, mock, test } from "bun:test";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import { createSystemConfigCacheInvalidation, createSystemConfigReader } from "../runtime";
import { testDatabase } from "./postgres-fixture";

const accountPolicyKey = "system-config:v1:section:account_policy";
const sessionKey = "system-config:v1:section:session";
const storedValue = { generatedPasswordLength: 16 };

function fixture() {
  const read = mock(async (_query: string, params: readonly unknown[]) => {
    const value = params.includes("session") ? SYSTEM_CONFIG_DEFAULTS.session : storedValue;
    return [[[JSON.stringify(value), 3802] as const]];
  });
  const redis = {
    get: mock(async (_key: string): Promise<string | null> => null),
    set: mock(async (_key: string, _value: string, _mode: "EX", _seconds: number) => "OK"),
    del: mock(async (_key: string) => 1),
  };
  const logger = { warn: mock(() => {}) };
  const reader = createSystemConfigReader({ db: testDatabase(read), redis, logger });
  return { reader, read, redis, logger };
}

test("uses a validated cache hit without querying PostgreSQL", async () => {
  const { reader, read, redis } = fixture();
  redis.get.mockResolvedValue(JSON.stringify({ generatedPasswordLength: 22 }));
  expect(await reader.readSection("account_policy")).toEqual({ generatedPasswordLength: 22 });
  expect(redis.get).toHaveBeenCalledWith(accountPolicyKey);
  expect(read).not.toHaveBeenCalled();
});

test("loads from PostgreSQL on a cache miss and backfills Redis with a 30-second TTL", async () => {
  const { reader, redis } = fixture();
  expect(await reader.readSection("account_policy")).toEqual(storedValue);
  expect(redis.set).toHaveBeenCalledWith(accountPolicyKey, JSON.stringify(storedValue), "EX", 30);
});

test.each(["{", "[]", '{"generatedPasswordLength":7}', '{"generatedPasswordLength":16,"extra":true}'])(
  "replaces unusable cached data %s with the PostgreSQL value",
  async (payload) => {
    const { reader, redis } = fixture();
    redis.get.mockResolvedValue(payload);
    expect(await reader.readSection("account_policy")).toEqual(storedValue);
    expect(redis.set).toHaveBeenCalledWith(accountPolicyKey, JSON.stringify(storedValue), "EX", 30);
  },
);

test("returns the PostgreSQL value when Redis reads and writes both fail", async () => {
  const { reader, redis, logger } = fixture();
  redis.get.mockRejectedValue(new Error("Redis GET failed"));
  redis.set.mockRejectedValue(new Error("Redis SET failed"));
  expect(await reader.readSection("account_policy")).toEqual(storedValue);
  expect(logger.warn).toHaveBeenCalledTimes(2);
});

test("shares overlapping reads of one section and reads a different section independently", async () => {
  const { reader, redis, read } = fixture();
  const pendingCacheRead = Promise.withResolvers<null>();
  redis.get.mockImplementation((key) => (key === accountPolicyKey ? pendingCacheRead.promise : Promise.resolve(null)));
  const pending = [reader.readSection("account_policy"), reader.readSection("account_policy")];
  try {
    expect(await reader.readSection("session")).toEqual(SYSTEM_CONFIG_DEFAULTS.session);
  } finally {
    pendingCacheRead.resolve(null);
  }
  expect(await Promise.all(pending)).toEqual([storedValue, storedValue]);
  expect(redis.get.mock.calls).toEqual([[accountPolicyKey], [sessionKey]]);
  expect(read).toHaveBeenCalledTimes(2);
});

test("uses defaults for an absent or invalid row without caching the fallback", async () => {
  const { reader, read, redis, logger } = fixture();
  read.mockResolvedValueOnce([]).mockResolvedValueOnce([[[JSON.stringify({ generatedPasswordLength: -1 }), 3802]]]);
  expect(await reader.readSection("account_policy")).toEqual({ generatedPasswordLength: 8 });
  expect(await reader.readSection("account_policy")).toEqual({ generatedPasswordLength: 8 });
  expect(redis.set).not.toHaveBeenCalled();
  expect(logger.warn).toHaveBeenCalledTimes(2);
});

test("propagates a PostgreSQL failure and allows the next read to retry", async () => {
  const { reader, read } = fixture();
  const outage = new Error("PostgreSQL disconnected");
  read.mockRejectedValueOnce(outage);
  const failure = await captureRejection(reader.readSection("account_policy"));
  expect(failure).toMatchObject({ cause: outage });
  expect(await reader.readSection("account_policy")).toEqual(storedValue);
});

test("invalidates the selected Redis key even when deletion fails temporarily", async () => {
  const { redis, logger } = fixture();
  const { invalidateSection } = createSystemConfigCacheInvalidation({ redis, logger });
  await invalidateSection("account_policy");
  redis.del.mockRejectedValueOnce(new Error("Redis DEL failed"));
  await invalidateSection("session");
  expect(redis.del.mock.calls).toEqual([[accountPolicyKey], [sessionKey]]);
  expect(logger.warn).toHaveBeenCalledTimes(1);
});
