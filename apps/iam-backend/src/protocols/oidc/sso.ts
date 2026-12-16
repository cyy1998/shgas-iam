import { createCodeExchange } from "@backend/identity/refresh-token-family";
import { createOidcAuthorizationCore, type OidcAuthorizationCoreOptions } from "./authorization";
import { createOidcClientAuthRateLimiter } from "./client-auth-rate-limit";
import { OidcStateUnavailableError } from "./errors";
import { createOidcLogoutCore, type OidcLogoutCoreOptions } from "./logout";
import { createOidcLogoutState } from "./logout-state";
import { createOidcRefreshTokenState } from "./refresh-token-state";
import { createOidcState } from "./state";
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
  type OidcIntrospectionResponse,
  OidcIntrospectionResponseSchema,
  OidcLoginGuardSchema,
  type OidcTokenResponse,
  OidcTokenResponseSchema,
} from "./wire";

interface OidcStorageOptions {
  db: Parameters<typeof createCodeExchange>[0];
  redis: { eval: (script: string, keyCount: number, ...args: string[]) => Promise<unknown> };
  namespace: string;
}

export interface OidcAuthorizationOptions extends OidcAuthorizationCoreOptions, Pick<OidcStorageOptions, "db"> {}

export interface OidcTokenOptions extends OidcTokenCoreOptions, OidcStorageOptions {
  clientAuthRateLimit?: { limit?: number; windowSeconds?: number };
}

export function createOidcAuthorization({ db, ...options }: OidcAuthorizationOptions) {
  return createOidcAuthorizationCore(options, createOidcState(db));
}

export function createOidcTokens({ db, redis, namespace, clientAuthRateLimit, ...options }: OidcTokenOptions) {
  return createOidcTokensCore(options, {
    exchange: createCodeExchange(db, (cause) => new OidcStateUnavailableError("unknown", { cause })),
    refreshTokens: createOidcRefreshTokenState(db),
    clientAuthRateLimiter: createOidcClientAuthRateLimiter({ redis, namespace, ...clientAuthRateLimit }),
  });
}

export function createOidcLogout({ db, ...options }: OidcLogoutCoreOptions & Pick<OidcStorageOptions, "db">) {
  return createOidcLogoutCore(options, createOidcLogoutState(db));
}
