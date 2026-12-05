import { createHash } from "node:crypto";
import {
  createFixedWindowCounter,
  parseFixedWindowCounterConfig,
} from "@backend/platform/runtime/redis/fixed-window-counter";
import { OidcStateUnavailableError } from "./errors";
import type { OidcStateRedis } from "./state";

/** The first failed Basic authentication starts a fixed window for this Client and IP. */
export function createOidcClientAuthRateLimiter(options: {
  redis: OidcStateRedis;
  namespace: string;
  limit?: number;
  windowSeconds?: number;
}) {
  const { namespace, limit, windowSeconds } = parseFixedWindowCounterConfig(options);
  const counter = createFixedWindowCounter(
    {
      async eval(...args) {
        try {
          return await options.redis.eval(...args);
        } catch {
          throw new OidcStateUnavailableError();
        }
      },
    },
    { limit, windowSeconds },
  );
  function key(clientId: string, ip: string) {
    const identity = createHash("sha256").update(`${clientId}\0${ip}`).digest("base64url");
    return `${namespace}:client-auth-failures:${identity}`;
  }
  return {
    isBlocked: (clientId: string, ip: string) => counter.isAtLimit(key(clientId, ip)),
    recordFailure: (clientId: string, ip: string) => counter.increment(key(clientId, ip)),
    clear: (clientId: string, ip: string) => counter.clear(key(clientId, ip)),
  };
}
export type OidcClientAuthRateLimiter = ReturnType<typeof createOidcClientAuthRateLimiter>;
