import { CustomError } from "@backend/platform/runtime/errors";
import { createClientAuthFailureLimiter } from "@backend/platform/runtime/redis/client-auth-rate-limit";
import { AuthErrorCode } from "@iam/contracts-auth";
import { RETRYABLE_SERVICE_UNAVAILABLE } from "@iam/contracts-core";
import { TOO_MANY_REQUESTS, UNAUTHORIZED } from "@iam/contracts-core/http";

export type CustomSsoClientAuthRateLimitOptions = { limit?: number; windowSeconds?: number };

export class CustomSsoClientAuthError extends CustomError {
  constructor(message = "非法Client") {
    super(message, {
      code: AuthErrorCode.InvalidSsoClient,
      httpStatus: UNAUTHORIZED,
    });
    this.name = "CustomSsoClientAuthError";
  }
}

export class CustomSsoClientAuthRateLimitedError extends CustomError {
  constructor(readonly retryAfterSeconds: number) {
    super("客户端认证失败次数过多，请稍后重试", {
      code: AuthErrorCode.SsoClientAuthRateLimited,
      httpStatus: TOO_MANY_REQUESTS,
    });
    this.name = "CustomSsoClientAuthRateLimitedError";
  }
}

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

type CustomSsoClientAuthRateLimiter = ReturnType<typeof createCustomSsoClientAuthRateLimiter>;

export function createCustomSsoClientAuthGate({
  credentials,
  rateLimiter,
}: {
  credentials: {
    authenticate: (clientCode: string, secret: string) => Promise<{ clientCode: string } | null>;
  };
  rateLimiter: CustomSsoClientAuthRateLimiter;
}) {
  return {
    async authenticate(clientCode: string, clientSecret: string, clientIp: string) {
      const status = await rateLimiter.checkBlocked(clientCode, clientIp);
      if (status.blocked) throw new CustomSsoClientAuthRateLimitedError(status.retryAfterSeconds);

      const authenticated = await credentials.authenticate(clientCode, clientSecret);
      if (!authenticated || authenticated.clientCode !== clientCode) {
        await rateLimiter.recordFailure(clientCode, clientIp);
        throw new CustomSsoClientAuthError();
      }
    },
    async clear(clientCode: string, clientIp: string) {
      await rateLimiter.clear(clientCode, clientIp);
    },
  };
}

export type CustomSsoClientAuthGate = ReturnType<typeof createCustomSsoClientAuthGate>;
