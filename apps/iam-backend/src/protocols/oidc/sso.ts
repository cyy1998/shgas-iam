import { createOidcAuthorizationCore, type OidcAuthorizationCoreOptions } from "./authorization";
import { createOidcClientAuthRateLimiter } from "./client-auth-rate-limit";
import { createOidcLogoutCore, type OidcLogoutCoreOptions } from "./logout";
import { createOidcLogoutState } from "./logout-state";
import { createOidcRefreshTokenState } from "./refresh-token-state";
import { createOidcState, type OidcStateRedis } from "./state";
import { createOidcTokenState } from "./token-state";
import { createOidcTokensCore, type OidcTokenCoreOptions } from "./tokens";

export type {
  OidcAuthorization,
  OidcAuthorizationResult,
  OidcBrowserInput,
} from "./authorization";
export { OidcExchangeFailure, OidcProtocolError, OidcStateUnavailableError } from "./errors";
export {
  type OidcLogout,
  type OidcLogoutEffect,
  OidcLogoutFailure,
} from "./logout";
export {
  createOidcSigningKeys,
  type OidcHintVerificationPort,
  OidcSigningKeyConfigurationError,
} from "./signing";
export type { OidcTokenClientAuthentication, OidcTokens } from "./tokens";
export { createOidcUserInfo, type OidcUserInfo } from "./userinfo";
export {
  type OidcAuthorizationResponse,
  OidcAuthorizationResponseSchema,
  OidcErrorSchema,
  OidcLoginGuardSchema,
  type OidcTokenResponse,
  OidcTokenResponseSchema,
} from "./wire";

interface OidcStorageOptions {
  redis: OidcStateRedis;
  namespace: string;
}

export interface OidcAuthorizationOptions extends OidcAuthorizationCoreOptions, OidcStorageOptions {}

export interface OidcTokenOptions extends OidcTokenCoreOptions, OidcStorageOptions {
  clientAuthRateLimit?: { limit?: number; windowSeconds?: number };
}

export function createOidcAuthorization({ redis, namespace, ...options }: OidcAuthorizationOptions) {
  return createOidcAuthorizationCore(options, createOidcState(redis, namespace));
}

export function createOidcTokens({ redis, namespace, clientAuthRateLimit, ...options }: OidcTokenOptions) {
  const tokens = createOidcTokenState(redis, namespace);
  return createOidcTokensCore(options, {
    codes: createOidcState(redis, namespace),
    tokens,
    refreshTokens: createOidcRefreshTokenState(
      redis,
      namespace,
      tokens.keyPrefix,
      options.refreshTokenGraceWindowMs ?? 5_000,
    ),
    clientAuthRateLimiter: createOidcClientAuthRateLimiter({ redis, namespace, ...clientAuthRateLimit }),
  });
}

export function createOidcLogout({ redis, namespace, ...options }: OidcLogoutCoreOptions & OidcStorageOptions) {
  return createOidcLogoutCore(options, createOidcLogoutState(redis, namespace));
}
