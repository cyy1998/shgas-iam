import { createClientAuthFailureLimiter } from "@backend/platform/runtime/redis/client-auth-rate-limit";
import { RETRYABLE_SERVICE_UNAVAILABLE } from "@iam/contracts-core";

export type CustomSsoClientAuthRateLimitOptions = { limit?: number; windowSeconds?: number };

class ClientAuthRateLimitUnavailableError extends Error {
  readonly retryability = RETRYABLE_SERVICE_UNAVAILABLE;

  constructor() {
    super("Custom SSO client authentication rate limit unavailable");
    this.name = "ClientAuthRateLimitUnavailableError";
  }
}

export function createCustomSsoClientAuthRateLimiter(
  options: CustomSsoClientAuthRateLimitOptions & {
    redis: { eval: (script: string, keyCount: number, ...args: string[]) => Promise<unknown> };
    namespace: string;
  },
) {
  const limiter = createClientAuthFailureLimiter({ ...options, keyPrefix: "custom-sso:client-auth-failures" });

  async function execute<T>(operation: () => Promise<T>) {
    try {
      return await operation();
    } catch {
      throw new ClientAuthRateLimitUnavailableError();
    }
  }

  return {
    checkBlocked: (clientCode: string, ip: string) => execute(() => limiter.checkBlocked(clientCode, ip)),
    recordFailure: (clientCode: string, ip: string) => execute(() => limiter.recordFailure(clientCode, ip)),
    clear: (clientCode: string, ip: string) => execute(() => limiter.clear(clientCode, ip)),
  };
}
