import { createHash } from "node:crypto";
import { RETRYABLE_SERVICE_UNAVAILABLE } from "@iam/contracts-core";
import { z } from "zod";

const BLOCK_STATUS_SCRIPT = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count < tonumber(ARGV[1]) then return 0 end
return math.max(redis.call('TTL', KEYS[1]), 1)
`;
const RECORD_FAILURE_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return count
`;

class ClientAuthRateLimitUnavailableError extends Error {
  readonly retryability = RETRYABLE_SERVICE_UNAVAILABLE;

  constructor() {
    super("Custom SSO client authentication rate limit unavailable");
    this.name = "ClientAuthRateLimitUnavailableError";
  }
}

export function createCustomSsoClientAuthRateLimiter(options: {
  redis: { eval: (script: string, keyCount: number, ...args: string[]) => Promise<unknown> };
  namespace: string;
  limit?: number;
  windowSeconds?: number;
}) {
  const namespace = z
    .string()
    .regex(/^[\w:-]+$/u)
    .parse(options.namespace);
  const limit = z
    .number()
    .int()
    .positive()
    .parse(options.limit ?? 5);
  const windowSeconds = z
    .number()
    .int()
    .positive()
    .parse(options.windowSeconds ?? 60);

  async function execute(script: string, clientCode: string, ip: string, ...args: string[]) {
    const identity = createHash("sha256")
      .update(JSON.stringify([clientCode, ip]))
      .digest("base64url");
    try {
      return await options.redis.eval(script, 1, `${namespace}:custom-sso:client-auth-failures:${identity}`, ...args);
    } catch {
      throw new ClientAuthRateLimitUnavailableError();
    }
  }

  return {
    async isBlocked(clientCode: string, ip: string) {
      const ttl = await execute(BLOCK_STATUS_SCRIPT, clientCode, ip, String(limit));
      if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl < 0)
        throw new ClientAuthRateLimitUnavailableError();
      return ttl === 0 ? ({ blocked: false } as const) : ({ blocked: true, retryAfterSeconds: ttl } as const);
    },
    async recordFailure(clientCode: string, ip: string) {
      await execute(RECORD_FAILURE_SCRIPT, clientCode, ip, String(windowSeconds));
    },
    async clear(clientCode: string, ip: string) {
      await execute("return redis.call('DEL', KEYS[1])", clientCode, ip);
    },
  };
}

export type CustomSsoClientAuthRateLimiter = ReturnType<typeof createCustomSsoClientAuthRateLimiter>;
