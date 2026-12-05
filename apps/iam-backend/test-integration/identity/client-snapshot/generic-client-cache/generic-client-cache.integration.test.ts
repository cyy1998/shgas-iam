import { beforeEach, expect, test } from "bun:test";
import {
  createGenericClientCache,
  createGenericClientCacheInvalidation,
} from "@backend/identity/client-snapshot/generic-cache";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import { waitForCondition } from "@iam/test-support/external-test-resources";
import type Redis from "ioredis";
import { z } from "zod";

const schema = z.strictObject({
  clientCode: z.string(),
  clientSecret: z.string(),
  createTime: z.date(),
  updateTime: z.date(),
  description: z.string(),
});
const client = {
  clientCode: "portal",
  clientSecret: "internal-secret",
  createTime: new Date("2026-01-01T00:00:00.000Z"),
  updateTime: new Date("2026-02-01T00:00:00.000Z"),
  description: "2026-11-25T00:00:00.000Z",
};
const codeKey = "client-cache:v1:code:portal";
const secretKey = "client-cache:v1:secret:internal-secret";

const harness = useExclusiveRedisTestHarness();
let readerRedis: Redis;
let adminRedis: Redis;
beforeEach(async () => {
  const scope = await harness().openScope("generic-client-cache", ["readerRedis", "adminRedis"]);
  ({ readerRedis, adminRedis } = scope.clients);
});

function fixture(ttlSeconds?: number) {
  let current: typeof client | null = client;
  const cache = createGenericClientCache({
    redis: readerRedis,
    schema,
    ttlSeconds,
    source: {
      getClientByCode: async (code) => (current?.clientCode === code ? current : null),
      getClientBySecret: async (secret) => (current?.clientSecret === secret ? current : null),
    },
  });
  return {
    cache,
    setCurrent(value: typeof client | null) {
      current = value;
    },
  };
}

test("a source hit populates both aliases with 30s TTL and cache hits restore dates", async () => {
  const { cache, setCurrent } = fixture();
  await adminRedis.set("cache:client:code:portal", JSON.stringify({ ...client, description: "legacy" }));
  expect(await cache.getClientByCode(client.clientCode)).toEqual(client);
  setCurrent(null);
  expect(await cache.getClientByCode(client.clientCode)).toEqual(client);
  expect(await cache.getClientBySecret(client.clientSecret)).toEqual(client);
  for (const key of [codeKey, secretKey]) {
    const ttl = await adminRedis.pttl(key);
    expect(ttl).toBeGreaterThan(28_000);
    expect(ttl).toBeLessThanOrEqual(30_000);
  }
});

test("expired aliases reload the source and source misses are not cached", async () => {
  const { cache, setCurrent } = fixture(1);
  expect(await cache.getClientBySecret(client.clientSecret)).toEqual(client);
  setCurrent(null);
  expect(await cache.getClientByCode(client.clientCode)).toEqual(client);
  await waitForCondition(async () => (await adminRedis.exists(codeKey, secretKey)) === 0, {
    timeoutMs: 3_000,
    description: "both generic Client aliases to expire",
  });
  expect(await cache.getClientByCode(client.clientCode)).toBeNull();
  expect(await cache.getClientBySecret(client.clientSecret)).toBeNull();
  expect(await adminRedis.exists(codeKey, secretKey)).toBe(0);
  setCurrent(client);
  expect(await cache.getClientByCode(client.clientCode)).toEqual(client);
});

test.each(["bad JSON", JSON.stringify({ ...client, clientSecret: "different-secret" })])(
  "ignores a broken or mismatched alias even when it otherwise looks like a Client",
  async (payload) => {
    const { cache, setCurrent } = fixture();
    await adminRedis.set(secretKey, payload, "EX", 30);
    expect(await cache.getClientBySecret(client.clientSecret)).toEqual(client);
    setCurrent(null);
    expect(await cache.getClientBySecret(client.clientSecret)).toEqual(client);
  },
);

test("rotation removes the code and both secret aliases immediately", async () => {
  const { cache, setCurrent } = fixture();
  expect(await cache.getClientByCode(client.clientCode)).toEqual(client);
  const rotated = { ...client, clientSecret: "rotated" };
  const rotatedKey = "client-cache:v1:secret:rotated";
  await adminRedis.set(rotatedKey, JSON.stringify({ ...rotated, description: "stale" }), "EX", 30);
  setCurrent(rotated);

  const invalidation = createGenericClientCacheInvalidation({ redis: adminRedis });
  await invalidation.invalidateUpdatedClient(client, rotated);
  expect(await adminRedis.mget(codeKey, secretKey, rotatedKey)).toEqual([null, null, null]);
  expect(await cache.getClientBySecret(client.clientSecret)).toBeNull();
  expect(await cache.getClientBySecret(rotated.clientSecret)).toEqual(rotated);
});

test("closed Redis connections allow source reads and best-effort invalidation", async () => {
  const { cache, setCurrent } = fixture();
  await cache.getClientByCode(client.clientCode);
  readerRedis.disconnect();
  const updated = { ...client, description: "source updated" };
  setCurrent(updated);

  await createGenericClientCacheInvalidation({ redis: readerRedis }).invalidateClient(client);
  expect(await cache.getClientByCode(client.clientCode)).toEqual(updated);
  expect(await cache.getClientBySecret(client.clientSecret)).toEqual(updated);
  expect(await adminRedis.get(codeKey)).toBe(JSON.stringify(client));
});

test("source lookup failures sanitize database errors so Internal API Secrets are not exposed", async () => {
  const secretValue = "super-sensitive-internal-secret";
  const cache = createGenericClientCache({
    redis: readerRedis,
    schema,
    source: {
      getClientByCode: async () => null,
      getClientBySecret: async (secret) => {
        throw new Error(`Failed query: select * from client where client_secret = $1 params: ${secret}`);
      },
    },
  });
  let failure: unknown;
  try {
    await cache.getClientBySecret(secretValue);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toBe("Generic Client lookup failed");
  expect((failure as Error).message).not.toContain(secretValue);
});
