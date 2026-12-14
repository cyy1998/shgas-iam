import { expect, mock, test } from "bun:test";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import { createSystemConfigReaderCore } from "../internal/runtime-core";

const key = "account_policy";
const value = { generatedPasswordLength: 16 };

test("deduplicates only concurrent reads of the same key and validates cached values", async () => {
  const cache = new Map<string, string>([[key, JSON.stringify({ generatedPasswordLength: -1 })]]);
  const readStored = mock(async () => ({ value }));
  const writes: unknown[] = [];
  const reader = createSystemConfigReaderCore({
    readStored,
    readCache: async (section) => cache.get(section) ?? null,
    async writeCache(section, encoded, ttl) {
      writes.push([section, JSON.parse(encoded), ttl]);
      cache.set(section, encoded);
    },
    ttlSeconds: 60,
  });
  const [first, second, session] = await Promise.all([
    reader.readSection(key),
    reader.readSection(key),
    reader.readSection("session"),
  ]);
  expect([first, second, session]).toEqual([value, value, SYSTEM_CONFIG_DEFAULTS.session]);
  expect(readStored).toHaveBeenCalledTimes(2);
  expect(writes).toEqual([[key, value, 60]]);
  expect(await reader.readSection(key)).toEqual(value);
  expect(readStored).toHaveBeenCalledTimes(2);
  cache.delete(key);
  expect(await reader.readSection(key)).toEqual(value);
  expect(readStored).toHaveBeenCalledTimes(3);
});

test("cache outages fall back to storage and do not mask a valid value", async () => {
  const events: string[] = [];
  const reader = createSystemConfigReaderCore({
    readStored: async () => ({ value }),
    readCache: async () => {
      throw new Error("read failed");
    },
    writeCache: async () => {
      throw new Error("write failed");
    },
    logger: { warn: ({ event }) => events.push(event) },
  });
  expect(await reader.readSection(key)).toEqual(value);
  expect(events).toEqual(["system_config.cache.read_failed", "system_config.cache.write_failed"]);
});

test("clears failed loads for retry and never caches defaults on missing or invalid rows", async () => {
  let attempt = 0;
  const writeCache = mock(async () => {});
  const reader = createSystemConfigReaderCore({
    readStored: async () => {
      if (++attempt === 1) throw new Error("unavailable");
      return attempt === 2 ? null : { value: { generatedPasswordLength: -1 } };
    },
    readCache: async () => "invalid JSON",
    writeCache,
  });
  expect(await captureRejection(reader.readSection(key))).toMatchObject({ message: "unavailable" });
  expect(await reader.readSection(key)).toEqual(SYSTEM_CONFIG_DEFAULTS[key]);
  expect(await reader.readSection(key)).toEqual(SYSTEM_CONFIG_DEFAULTS[key]);
  expect(writeCache).not.toHaveBeenCalled();
});
