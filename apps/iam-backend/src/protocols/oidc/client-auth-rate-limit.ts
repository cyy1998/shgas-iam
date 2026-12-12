import { createClientAuthFailureLimiter } from "@backend/platform/runtime/redis/client-auth-rate-limit";
import { OidcStateUnavailableError } from "./errors";
import type { OidcStateRedis } from "./state";

export function createOidcClientAuthRateLimiter(options: {
  redis: OidcStateRedis;
  namespace: string;
  limit?: number;
  windowSeconds?: number;
}) {
  return createClientAuthFailureLimiter({
    ...options,
    keyPrefix: "client-auth-failures",
    redis: {
      async eval(...args) {
        try {
          return await options.redis.eval(...args);
        } catch {
          throw new OidcStateUnavailableError();
        }
      },
    },
  });
}
