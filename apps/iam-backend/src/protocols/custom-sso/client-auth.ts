import { CustomError } from "@backend/platform/runtime/errors";
import { AuthErrorCode } from "@iam/contracts-auth";
import { TOO_MANY_REQUESTS, UNAUTHORIZED } from "@iam/contracts-core/http";
import type { CustomSsoProtocolStores } from "./protocol/ports";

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

export function createCustomSsoClientAuthGate({
  credentials,
  rateLimiter,
}: {
  credentials: {
    authenticate: (clientCode: string, secret: string) => Promise<{ clientCode: string } | null>;
  };
  rateLimiter: CustomSsoProtocolStores["clientAuthRateLimiter"];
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
