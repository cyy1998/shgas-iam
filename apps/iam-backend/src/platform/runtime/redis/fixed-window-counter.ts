import { createHash } from "node:crypto";
import { z } from "zod";

const READ_COUNT_LUA = "return redis.call('GET',KEYS[1]) or '0'";
const READ_BLOCK_TTL_LUA = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count < tonumber(ARGV[1]) then return 0 end
return math.max(redis.call('TTL', KEYS[1]), 1)
`;
const INCREMENT_LUA = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return count
`;
const DELETE_LUA = "return redis.call('DEL',KEYS[1])";

const namespaceSchema = z.string().regex(/^[\w:-]+$/u);
const positiveInteger = z.number().int().positive();

export function hashFixedWindowKeyParts(...parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
}

export function parseFixedWindowCounterConfig(options: { namespace: string; limit?: number; windowSeconds?: number }) {
  return {
    namespace: namespaceSchema.parse(options.namespace),
    limit: positiveInteger.parse(options.limit ?? 5),
    windowSeconds: positiveInteger.parse(options.windowSeconds ?? 60),
  };
}

export function createFixedWindowCounter(
  redis: { eval: (script: string, keyCount: number, ...args: string[]) => Promise<unknown> },
  { limit, windowSeconds }: Pick<ReturnType<typeof parseFixedWindowCounterConfig>, "limit" | "windowSeconds">,
) {
  return {
    async isAtLimit(key: string) {
      return Number(await redis.eval(READ_COUNT_LUA, 1, key)) >= limit;
    },
    async retryAfterSeconds(key: string) {
      const ttl = await redis.eval(READ_BLOCK_TTL_LUA, 1, key, String(limit));
      return z.number().int().nonnegative().parse(ttl);
    },
    async increment(key: string) {
      await redis.eval(INCREMENT_LUA, 1, key, String(windowSeconds));
    },
    async clear(key: string) {
      await redis.eval(DELETE_LUA, 1, key);
    },
  };
}
