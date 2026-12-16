import { createCodeExchange } from "@backend/identity/refresh-token-family";
import { CustomSsoStateUnavailableError } from "./authorization.error";
import {
  type CustomSsoClientAuthRateLimitOptions,
  createCustomSsoClientAuthRateLimiter,
} from "./client-auth-rate-limit";
import { type CustomSsoAuthorizationCoreOptions, createCustomSsoAuthorizationCore } from "./protocol/authorization";
import { type CustomSsoOperationsCoreOptions, createCustomSsoOperationsCore } from "./protocol/operations";
import { createCustomSsoRefreshTokenState } from "./protocol/refresh-token-state";
import { createCustomSsoState } from "./protocol/state";

export { CustomSsoStateUnavailableError, InvalidRedirectUriError, InvalidSsoClientError } from "./authorization.error";
export {
  CustomSsoClientAuthError,
  CustomSsoClientAuthRateLimitedError,
} from "./client-auth";
export type { CustomSsoClientAuthRateLimitOptions } from "./client-auth-rate-limit";
export type { CustomSsoAuthorization } from "./protocol/authorization";
export {
  type CustomSso,
  type CustomSsoCodeConsumption,
  type CustomSsoExchangeEffect,
  CustomSsoExchangeFailure,
  type CustomSsoExchangeResult,
  type CustomSsoOperations,
  type CustomSsoRefreshEffect,
  CustomSsoRefreshFailure,
  type CustomSsoRefreshOutcome,
  type CustomSsoRefreshResult,
} from "./protocol/operations";
export { createTrustedSsoResumeStore } from "./protocol/state";
export { CustomSsoRequestMismatchError, shouldPreserveCustomSsoSessionCookie } from "./protocol-validation.error";
export { createSsoRedirectUrlValidator } from "./redirect-url.validator";
export { createRootSessionService } from "./root-session";

interface CustomSsoStorageOptions {
  db: Parameters<typeof createCodeExchange>[0];
  redis: { eval: (script: string, keyCount: number, ...args: string[]) => Promise<unknown> };
  namespace: string;
}

export interface CustomSsoAuthorizationOptions
  extends CustomSsoAuthorizationCoreOptions,
    Pick<CustomSsoStorageOptions, "db"> {}

export function createCustomSsoAuthorization({ db, ...options }: CustomSsoAuthorizationOptions) {
  return createCustomSsoAuthorizationCore(options, createCustomSsoState(db));
}

export interface CustomSsoOperationsOptions extends CustomSsoOperationsCoreOptions, CustomSsoStorageOptions {
  clientAuthRateLimit?: CustomSsoClientAuthRateLimitOptions;
}

export function createCustomSsoOperations({
  db,
  redis,
  namespace,
  clientAuthRateLimit,
  ...options
}: CustomSsoOperationsOptions) {
  return createCustomSsoOperationsCore(options, {
    exchange: createCodeExchange(db, (cause) => new CustomSsoStateUnavailableError("unknown", { cause })),
    refreshTokens: createCustomSsoRefreshTokenState(db),
    clientAuthRateLimiter: createCustomSsoClientAuthRateLimiter({ redis, namespace, ...clientAuthRateLimit }),
  });
}
