import { createHash } from "node:crypto";
import {
  createFixedWindowCounter,
  parseFixedWindowCounterConfig,
} from "@backend/platform/runtime/redis/fixed-window-counter";
import { RETRYABLE_SERVICE_UNAVAILABLE } from "@iam/contracts-core";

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
  const { namespace, limit, windowSeconds } = parseFixedWindowCounterConfig(options);
  const counter = createFixedWindowCounter(options.redis, { limit, windowSeconds });

  function key(clientCode: string, ip: string) {
    const identity = createHash("sha256")
      .update(JSON.stringify([clientCode, ip]))
      .digest("base64url");
    return `${namespace}:custom-sso:client-auth-failures:${identity}`;
  }

  async function execute<T>(operation: () => Promise<T>) {
    try {
      return await operation();
    } catch {
      throw new ClientAuthRateLimitUnavailableError();
    }
  }

  return {
    async isBlocked(clientCode: string, ip: string) {
      const ttl = await execute(() => counter.retryAfterSeconds(key(clientCode, ip)));
      return ttl === 0 ? ({ blocked: false } as const) : ({ blocked: true, retryAfterSeconds: ttl } as const);
    },
    async recordFailure(clientCode: string, ip: string) {
      await execute(() => counter.increment(key(clientCode, ip)));
    },
    async clear(clientCode: string, ip: string) {
      await execute(() => counter.clear(key(clientCode, ip)));
    },
  };
}

export type CustomSsoClientAuthRateLimiter = ReturnType<typeof createCustomSsoClientAuthRateLimiter>;
