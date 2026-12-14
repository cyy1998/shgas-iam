import {
  type CustomSsoClientAuthRateLimitOptions,
  createCustomSsoClientAuthRateLimiter,
} from "./client-auth-rate-limit";
import { type CustomSsoAuthorizationCoreOptions, createCustomSsoAuthorizationCore } from "./protocol/authorization";
import { type CustomSsoOperationsCoreOptions, createCustomSsoOperationsCore } from "./protocol/operations";
import { createCustomSsoRefreshTokenState } from "./protocol/refresh-token-state";
import { createCustomSsoState } from "./protocol/state";
import type { CustomSsoStateRedis } from "./protocol/state-redis";
import { createCustomSsoTokenState } from "./protocol/token-state";

export {
  InvalidRedirectUriError,
  InvalidSsoClientError,
} from "./authorization.error";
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
export { CustomSsoStateUnavailableError } from "./protocol/state-redis";
export { CustomSsoRequestMismatchError, shouldPreserveCustomSsoSessionCookie } from "./protocol-validation.error";
export { createSsoRedirectUrlValidator } from "./redirect-url.validator";
export { createRootSessionService } from "./root-session";

interface CustomSsoStorageOptions {
  redis: CustomSsoStateRedis;
  namespace: string;
}

export interface CustomSsoAuthorizationOptions extends CustomSsoAuthorizationCoreOptions, CustomSsoStorageOptions {}

export function createCustomSsoAuthorization({ redis, namespace, ...options }: CustomSsoAuthorizationOptions) {
  return createCustomSsoAuthorizationCore(options, createCustomSsoState(redis, namespace));
}

export interface CustomSsoOperationsOptions extends CustomSsoOperationsCoreOptions, CustomSsoStorageOptions {
  clientAuthRateLimit?: CustomSsoClientAuthRateLimitOptions;
}

export function createCustomSsoOperations({
  redis,
  namespace,
  clientAuthRateLimit,
  ...options
}: CustomSsoOperationsOptions) {
  const tokens = createCustomSsoTokenState(redis, namespace);
  return createCustomSsoOperationsCore(options, {
    codes: createCustomSsoState(redis, namespace),
    tokens,
    refreshTokens: createCustomSsoRefreshTokenState(redis, namespace, {
      accessTokenKeyPrefix: tokens.keyPrefix,
      graceWindowMs: options.refreshTokenGraceWindowMs,
    }),
    clientAuthRateLimiter: createCustomSsoClientAuthRateLimiter({ redis, namespace, ...clientAuthRateLimit }),
  });
}
