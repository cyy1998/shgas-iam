import { createClientAuthFailureLimiter } from "@backend/platform/runtime/redis/client-auth-rate-limit";
import { OidcStateUnavailableError } from "./errors";

export function createOidcClientAuthRateLimiter(options: {
  redis: { eval: (script: string, keyCount: number, ...args: string[]) => Promise<unknown> };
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
