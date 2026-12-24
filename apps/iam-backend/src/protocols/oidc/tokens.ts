import type {
  ClientSnapshotReader,
  ClientSnapshotValue,
  createClientSecretAuthenticator,
} from "@backend/identity/client-snapshot";
import {
  type OnlineRefreshIssuanceLifetime,
  resolveOnlineRefreshLifetimes,
} from "@backend/identity/refresh-token-family/online-session";
import type { AuthenticatedClient, SessionKernel, SessionScope } from "@backend/identity/session-kernel/core";
import { createSubjectProjection, SubjectAccessDisabledError } from "@backend/identity/subject-access/core";
import { verifyPkceS256 } from "@backend/platform/runtime/pkce";
import {
  ClientCodeSchema,
  ClientSsoProtocol,
  ClientStatus,
  DEFAULT_CONFIDENTIAL_OIDC_AUTH_METHODS,
  getClientSsoTokenEndpointAuthMethods,
  isClientSsoPkceRequired,
  isClientSsoRefreshTokenEnabled,
  matchesRegisteredOidcOrigin,
  OIDC_SUPPORTED_SCOPES,
  OidcClientType,
  OidcScope,
  OidcTokenEndpointAuthMethod,
  SubjectClaim,
} from "@iam/contracts-core";
import type { OptionalSubjectClaim, SubjectFactsSnapshot } from "@iam/contracts-core/subject-projection";
import { SUBJECT_CLAIM_CATALOG } from "@iam/contracts-core/subject-projection";
import { z } from "zod";
import { matchesCodeBinding, parseAuthorizationCode } from "../authorization-code";
import { OidcExchangeFailure, OidcProtocolError, OidcStateUnavailableError } from "./errors";
import type { OidcProtocolStores } from "./ports";
import { effectiveRefreshScopes, executeOidcRefreshToken } from "./refresh";
import type { OidcSigningPort } from "./signing";
import type { OidcIntrospectionResponse, OidcTokenResponse } from "./wire";
import { codeRecordSchema, randomHandle } from "./wire";

export interface OidcTokenCoreOptions {
  kernel: SessionKernel;
  clients: ClientSnapshotReader;
  credentials: ReturnType<typeof createClientSecretAuthenticator>;
  subjectFacts: { read: (subjectIdentifier: string) => Promise<SubjectFactsSnapshot | null> };
  signing: OidcSigningPort;
  tokenTtlSeconds: number;
  refreshAccessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
  refreshTokenGraceWindowMs?: number;
  failureEffectTimeoutMs?: number;
}
export type OidcTokenClientAuthentication =
  | {
      authentication: `${OidcTokenEndpointAuthMethod.None}`;
      clientSecret?: undefined;
      clientIp?: string;
    }
  | {
      authentication:
        | `${OidcTokenEndpointAuthMethod.ClientSecretBasic}`
        | `${OidcTokenEndpointAuthMethod.ClientSecretPost}`;
      clientSecret?: string;
      clientIp: string;
    };

type ClientAuthenticationInput = OidcTokenClientAuthentication & {
  clientId: string;
  origin?: string;
  allowOrigin?: () => void;
};

export type OidcTokenInput = ClientAuthenticationInput & {
  code?: string;
  grantType: string;
  refreshToken?: string;
  scope?: string;
  redirectUri?: string;
  codeVerifier?: string;
  invalidParameters?: boolean;
};

type TokenTargetInput = ClientAuthenticationInput & {
  token?: string;
  tokenTypeHint?: string;
  invalidParameters?: boolean;
};
export type OidcTokenRevocationInput = TokenTargetInput;
export type OidcTokenIntrospectionInput = TokenTargetInput;

const userInfoClaimsByScope: Record<OidcScope, readonly OptionalSubjectClaim[]> = {
  [OidcScope.OpenId]: [],
  [OidcScope.Profile]: [SubjectClaim.ProfileUsername, SubjectClaim.ProfileName],
  [OidcScope.Phone]: [SubjectClaim.ProfilePhone],
  [OidcScope.IamCustomAttributes]: [SubjectClaim.ProfileCustomAttributes],
  [OidcScope.IamEmployments]: [SubjectClaim.ProfileEmployments],
  [OidcScope.IamAuthorization]: [SubjectClaim.IamAuthorization],
};

const accessBearer = /^oa_[\w-]{43}$/u;
const refreshBearer = /^or_[\w-]{43}$/u;

function invalidGrant() {
  return new OidcProtocolError("invalid_grant", "Authorization grant is invalid");
}
function accept(snapshot: ClientSnapshotValue) {
  if (snapshot.status === ClientStatus.Maintenance)
    throw new OidcProtocolError("temporarily_unavailable", "Client is under maintenance", 503);
  if (
    snapshot.status !== ClientStatus.Enable ||
    !snapshot.ssoEnabled ||
    snapshot.ssoConfig?.protocol !== ClientSsoProtocol.Oidc
  ) {
    throw new OidcProtocolError("unauthorized_client", "Client is not enabled for OIDC");
  }
  return snapshot.ssoConfig;
}
type OidcConfig = ReturnType<typeof accept>;
type Deliver<T> = (response: OidcTokenResponse) => Promise<T> | T;

export function createOidcTokensCore(
  options: OidcTokenCoreOptions,
  stores: Omit<OidcProtocolStores, "logout" | "codes">,
) {
  const ttlSeconds = z.number().int().positive();
  const ttl = ttlSeconds.parse(options.tokenTtlSeconds);
  const refreshAccessTtl = ttlSeconds.parse(options.refreshAccessTokenTtlSeconds ?? Math.min(900, ttl));
  const refreshTtl = ttlSeconds.parse(options.refreshTokenTtlSeconds ?? 86_400);
  const graceWindowMs = options.refreshTokenGraceWindowMs ?? 5_000;
  const timeout = z
    .number()
    .int()
    .min(1)
    .max(5000)
    .parse(options.failureEffectTimeoutMs ?? 1000);
  async function bounded<T>(effect: () => Promise<T>, fallback: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve()
          .then(effect)
          .catch(() => fallback),
        new Promise<T>((resolve) => {
          timer = setTimeout(resolve, timeout, fallback);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  const { exchange, refreshTokens, clientAuthRateLimiter } = stores;
  return {
    jwks: options.signing.jwks,
    discovery: (issuer: string) => ({
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      token_endpoint_auth_methods_supported: Object.values(OidcTokenEndpointAuthMethod),
      revocation_endpoint: `${issuer}/revoke`,
      revocation_endpoint_auth_methods_supported: Object.values(OidcTokenEndpointAuthMethod),
      introspection_endpoint: `${issuer}/introspect`,
      introspection_endpoint_auth_methods_supported: [...DEFAULT_CONFIDENTIAL_OIDC_AUTH_METHODS],
      id_token_signing_alg_values_supported: ["RS256"],
    }),
    forIssuer(issuer: string) {
      async function prepareTokens(
        sessions: SessionScope,
        observed: AuthenticatedClient,
        scope: string,
        lifetime: OnlineRefreshIssuanceLifetime,
        nonce?: string,
        authentication: { authTime: number; amr: readonly string[] } = {
          authTime: observed.userSession.authTime,
          amr: observed.userSession.amr,
        },
      ) {
        const response: OidcTokenResponse = {
          access_token: `oa_${randomHandle()}`,
          token_type: "Bearer",
          expires_in: lifetime.remainingSeconds,
          scope,
        };
        const scopes = new Set(scope.split(" "));
        if (!scopes.has(OidcScope.OpenId)) return { response };

        const claims: OptionalSubjectClaim[] = [];
        if (scopes.has(OidcScope.Profile)) claims.push(SubjectClaim.ProfileUsername, SubjectClaim.ProfileName);
        if (scopes.has(OidcScope.Phone)) claims.push(SubjectClaim.ProfilePhone);
        const subject = await createSubjectProjection(sessions, options.subjectFacts).resolve(
          {
            subjectIdentifier: observed.subject.subjectIdentifier,
            clientCode: observed.clientSession.clientId,
            selection: { catalogVersion: SUBJECT_CLAIM_CATALOG.version, optionalClaims: claims },
          },
          observed.subject,
        );
        const sid = sessions.deriveExternalSid(observed, issuer);
        response.id_token = await options.signing.sign({
          sub: subject.subjectIdentifier,
          ...(sid === null ? {} : { sid }),
          iss: issuer,
          aud: observed.clientSession.clientId,
          iat: Math.floor(lifetime.issuedAt / 1000),
          exp: Math.floor(lifetime.expiresAt / 1000),
          auth_time: Math.floor(authentication.authTime / 1000),
          ...(authentication.amr.length > 0 ? { amr: [...authentication.amr] } : {}),
          ...(nonce === undefined ? {} : { nonce }),
          ...(subject.username === undefined ? {} : { preferred_username: subject.username }),
          ...(subject.name === undefined ? {} : { name: subject.name }),
          ...(subject.phone ? { phone_number: subject.phone } : {}),
        });
        return { response };
      }

      async function exchangeCode<T>(
        sessions: SessionScope,
        input: OidcTokenInput,
        config: OidcConfig,
        deliver: Deliver<T>,
      ) {
        if (!input.code) throw new OidcProtocolError("invalid_request", "code is required");
        if (!input.redirectUri) throw new OidcProtocolError("invalid_request", "redirect_uri is required");
        if (!z.url().safeParse(input.redirectUri).success)
          throw new OidcProtocolError("invalid_request", "redirect_uri is invalid");
        const identity = parseAuthorizationCode(input.code);
        if (!identity) throw invalidGrant();
        try {
          const taken = await exchange(
            {
              protocol: "oidc",
              clientCode: input.clientId,
              expectedIssuer: issuer,
              codeDigest: identity.codeDigest,
            },
            async (tx, row) => {
              const parsed = codeRecordSchema.safeParse({ ...row.payload, codeId: identity.codeId });
              if (!parsed.success)
                throw new OidcExchangeFailure(new OidcStateUnavailableError("corrupt"), "corrupt", { kind: "none" });
              const code = parsed.data;
              if (code.clientId !== input.clientId || code.issuer !== issuer || !matchesCodeBinding(code, row)) {
                throw invalidGrant();
              }
              if (code.codeChallenge !== undefined) {
                if (!input.codeVerifier) throw new OidcProtocolError("invalid_request", "code_verifier is required");
                if (!verifyPkceS256(input.codeVerifier, code.codeChallenge)) throw invalidGrant();
              } else if (input.codeVerifier !== undefined || isClientSsoPkceRequired(config)) {
                throw invalidGrant();
              }
              if (input.redirectUri !== code.redirectUri) throw invalidGrant();
              const target = {
                userSessionId: row.userSessionId,
                clientSessionId: row.clientSessionId,
                clientId: input.clientId,
              };
              const resolved = await sessions.authenticateClient(target, tx);
              if (resolved.status !== "resolved") throw invalidGrant();
              const observed = resolved.value;
              if (
                code.expiresAt > observed.userSession.expiresAt ||
                code.expiresAt > observed.clientSession.expiresAt
              ) {
                throw invalidGrant();
              }
              const refreshEnabled = isClientSsoRefreshTokenEnabled(config);
              let lifetime: OnlineRefreshIssuanceLifetime;
              let refreshLifetime: OnlineRefreshIssuanceLifetime | undefined;
              if (refreshEnabled) {
                const lifetimes = await resolveOnlineRefreshLifetimes(sessions, observed, {
                  accessTtlSeconds: config.refreshToken?.accessTokenTtlSeconds ?? refreshAccessTtl,
                  refreshTtlSeconds: config.refreshToken?.ttlSeconds ?? refreshTtl,
                });
                if (!lifetimes) throw invalidGrant();
                lifetime = lifetimes.access;
                refreshLifetime = lifetimes.refresh;
              } else {
                lifetime = await sessions.getIssuanceLifetime(observed, ttl);
                if (lifetime.remainingSeconds <= 0) throw invalidGrant();
              }

              const { response } = await prepareTokens(sessions, observed, code.scope, lifetime, code.nonce);
              const refresh = refreshLifetime
                ? {
                    refreshToken: refreshTokens.generateBearer(),
                    ttlSeconds: refreshLifetime.remainingSeconds,
                    metadata: {
                      issuer,
                      scope: code.scope,
                      authTime: observed.userSession.authTime,
                      amr: observed.userSession.amr,
                    },
                  }
                : undefined;
              if (refresh) response.refresh_token = refresh.refreshToken;
              return {
                access: {
                  protocol: "oidc" as const,
                  issuer,
                  scope: code.scope,
                  bearer: response.access_token,
                  lifetime,
                },
                refresh,
                deliver: async () => {
                  if (response.id_token) await sessions.recordOidcIssuer(row.clientSessionId, issuer, tx);
                  return deliver(response);
                },
              };
            },
            invalidGrant,
            input.authentication === OidcTokenEndpointAuthMethod.None
              ? undefined
              : () => clientAuthRateLimiter.clear(input.clientId, input.clientIp),
          );
          if (taken.kind === "failed") {
            if (taken.error instanceof OidcExchangeFailure) throw taken.error;
            const { compensation } = taken;
            throw new OidcExchangeFailure(
              taken.error,
              "consumed",
              !compensation
                ? { kind: "none" }
                : compensation.familyStatus
                  ? {
                      kind: "refresh_family_compensated",
                      status: compensation.status,
                      familyStatus: compensation.familyStatus,
                    }
                  : { kind: "token_compensated", status: compensation.status },
            );
          }
          if (taken.kind === "issuer_mismatch")
            throw new OidcExchangeFailure(invalidGrant(), "consumed", { kind: "none" });
          if (taken.kind === "issued") return taken.value;
          if (taken.kind === "missing" || !taken.issuedTokenDigest)
            throw new OidcExchangeFailure(invalidGrant(), "missing", { kind: "none" });
          const status = taken.tokenRevoked ? "removed" : "missing";
          throw new OidcExchangeFailure(
            invalidGrant(),
            "missing",
            taken.issuedRefreshFamilyId
              ? {
                  kind: "code_replay_family_revoked",
                  status,
                  familyStatus: taken.familyRevoked ? "revoked" : "family_revoked",
                }
              : { kind: "replay_token_revoked", status },
          );
        } catch (failure) {
          if (failure instanceof OidcExchangeFailure) throw failure;
          throw new OidcExchangeFailure(failure, "unknown", { kind: "none" });
        }
      }

      async function authenticateClient(input: ClientAuthenticationInput) {
        if (input.authentication !== OidcTokenEndpointAuthMethod.None) {
          const blocked = await clientAuthRateLimiter.checkBlocked(input.clientId, input.clientIp);
          if (blocked.blocked) {
            throw new OidcProtocolError(
              "temporarily_unavailable",
              "Client authentication rate limit exceeded; retry after indicated delay",
              429,
              undefined,
              false,
              "client_auth_rate_limited",
              blocked.retryAfterSeconds,
            );
          }
        }
        const invalidClient = (description = "Client authentication failed") =>
          new OidcProtocolError(
            "invalid_client",
            description,
            input.authentication === OidcTokenEndpointAuthMethod.ClientSecretBasic ? 401 : 400,
          );
        try {
          if (!ClientCodeSchema.safeParse(input.clientId).success) throw invalidClient();
          const snapshot = await options.clients.acquire(input.clientId);
          if (snapshot.kind !== "present" || snapshot.value.clientCode !== input.clientId) throw invalidClient();
          const { ssoConfig } = snapshot.value;
          const config = ssoConfig?.protocol === ClientSsoProtocol.Oidc ? ssoConfig : undefined;
          const publicClient = config?.clientType === OidcClientType.Public;
          if (publicClient && matchesRegisteredOidcOrigin(config.redirectUris, input.origin)) {
            input.allowOrigin?.();
          }
          const methods = config
            ? getClientSsoTokenEndpointAuthMethods(config)
            : DEFAULT_CONFIDENTIAL_OIDC_AUTH_METHODS;
          if (!methods.some((method) => method === input.authentication)) {
            throw invalidClient("Client authentication method is not allowed");
          }
          if (!publicClient) {
            if (!input.clientSecret) throw invalidClient();
            const authenticated = await options.credentials.authenticate(input.clientId, input.clientSecret);
            if (!authenticated || authenticated.clientCode !== input.clientId) throw invalidClient();
          }
          return snapshot.value;
        } catch (error) {
          if (
            input.authentication !== OidcTokenEndpointAuthMethod.None &&
            error instanceof OidcProtocolError &&
            error.errorCode === "invalid_client"
          ) {
            await clientAuthRateLimiter.recordFailure(input.clientId, input.clientIp);
          }
          throw error;
        }
      }

      async function authenticateTokenRequest(input: TokenTargetInput, action: "revocation" | "introspection") {
        if (action === "introspection" && input.authentication === OidcTokenEndpointAuthMethod.None) {
          throw new OidcProtocolError("invalid_client", "Client authentication is required", 401);
        }
        const config = accept(await authenticateClient(input));
        if (input.invalidParameters) throw new OidcProtocolError("invalid_request", `Invalid ${action} parameters`);
        if (!input.token) throw new OidcProtocolError("invalid_request", "token is required");
        if (input.authentication !== OidcTokenEndpointAuthMethod.None) {
          await clientAuthRateLimiter.clear(input.clientId, input.clientIp);
        }
        return { bearer: input.token, config };
      }

      async function resolveAccessToken(sessions: SessionScope, bearer: string) {
        const verified = await sessions.verifyAccessToken({ bearer, protocol: "oidc", expectedIssuer: issuer });
        if (!verified?.token.scope) throw invalidGrant();
        const { observation } = verified;
        const { clientId } = observation.clientSession;
        const snapshot = await options.clients.acquire(clientId);
        if (snapshot.kind !== "present" || snapshot.value.clientCode !== clientId) throw invalidGrant();
        const config = accept(snapshot.value);
        return {
          token: {
            clientId,
            scope: verified.token.scope,
            issuedAt: verified.token.issuedAt.getTime(),
            expiresAt: verified.token.expiresAt.getTime(),
          },
          observation,
          config,
        };
      }

      return {
        async revoke(input: OidcTokenRevocationInput): Promise<void> {
          const { bearer } = await authenticateTokenRequest(input, "revocation");
          if (refreshBearer.test(bearer)) {
            await refreshTokens.revokeByBearer(bearer, input.clientId, issuer);
          } else if (accessBearer.test(bearer)) {
            await options.kernel.run((sessions) =>
              sessions.revokeOidcAccessToken({ bearer, clientCode: input.clientId, issuer }),
            );
          }
        },
        async introspect(input: OidcTokenIntrospectionInput): Promise<OidcIntrospectionResponse> {
          const { bearer, config } = await authenticateTokenRequest(input, "introspection");
          return options.kernel
            .run(async (sessions): Promise<OidcIntrospectionResponse> => {
              const { clientId } = input;
              const claims = { active: true, client_id: clientId, aud: clientId, iss: issuer } as const;
              if (accessBearer.test(bearer)) {
                const verified = await sessions.verifyOidcAccessTokenForClient({
                  bearer,
                  clientCode: clientId,
                  issuer,
                });
                if (!verified?.token.scope) return { active: false };
                return {
                  ...claims,
                  sub: verified.observation.subject.subjectIdentifier,
                  scope: verified.token.scope,
                  exp: Math.floor(verified.token.expiresAt.getTime() / 1000),
                  iat: Math.floor(verified.token.issuedAt.getTime() / 1000),
                  token_type: "Bearer",
                  jti: verified.token.tokenId,
                };
              }
              if (!refreshBearer.test(bearer) || !isClientSsoRefreshTokenEnabled(config)) return { active: false };
              const inspected = await refreshTokens.inspect(bearer, clientId);
              if (inspected.kind !== "active" || inspected.family.metadata.issuer !== issuer) return { active: false };
              const { family } = inspected;
              const effectiveScopes = effectiveRefreshScopes(family.metadata.scope, config.allowedScopes);
              if (effectiveScopes.length === 0) return { active: false };
              const resolved = await sessions.authenticateClient({
                userSessionId: family.userSessionId,
                clientSessionId: family.clientSessionId,
                clientId,
              });
              if (resolved.status !== "resolved") return { active: false };
              return {
                ...claims,
                sub: resolved.value.subject.subjectIdentifier,
                scope: effectiveScopes.join(" "),
                exp: Math.floor(family.expiresAt.getTime() / 1000),
                iat: Math.floor(family.createdAt.getTime() / 1000),
                token_type: "refresh_token",
                jti: family.familyId,
              };
            })
            .catch((error: unknown) => {
              if (error instanceof SubjectAccessDisabledError) return { active: false } as const;
              throw error;
            });
        },
        async exchange<T>(input: OidcTokenInput, deliver: Deliver<T>): Promise<T> {
          const client = await authenticateClient(input);
          const config = accept(client);
          if (input.invalidParameters) throw new OidcProtocolError("invalid_request", "Invalid token parameters");
          if (!input.grantType) throw new OidcProtocolError("invalid_request", "grant_type is required");
          if (input.grantType === "authorization_code")
            return options.kernel.run((sessions) => exchangeCode(sessions, input, config, deliver));
          const deliverAndClear: Deliver<T> =
            input.authentication === OidcTokenEndpointAuthMethod.None
              ? deliver
              : async (response) => {
                  const delivered = await deliver(response);
                  await clientAuthRateLimiter.clear(input.clientId, input.clientIp);
                  return delivered;
                };
          if (input.grantType === "refresh_token")
            return options.kernel.run((sessions) =>
              executeOidcRefreshToken({
                issuer,
                input,
                config,
                sessions,
                refreshTokens,
                defaults: { accessTtlSeconds: refreshAccessTtl, refreshTtlSeconds: refreshTtl, graceWindowMs },
                bounded,
                prepareTokens: (...args) => prepareTokens(sessions, ...args),
                deliver: deliverAndClear,
              }),
            );
          throw new OidcProtocolError("unsupported_grant_type", "Grant type is not supported");
        },
        resolveAccessToken(bearer: string) {
          return options.kernel.run((sessions) => resolveAccessToken(sessions, bearer));
        },
        resolveUserInfo(bearer: string, origin?: string, allowOrigin?: () => void) {
          return options.kernel.run(async (sessions) => {
            const { config, token, observation } = await resolveAccessToken(sessions, bearer).catch(
              (error: unknown) => {
                if (error instanceof OidcProtocolError && error.status !== 503)
                  throw new OidcProtocolError("invalid_token", "Access Token is invalid", 401);
                throw error;
              },
            );
            if (matchesRegisteredOidcOrigin(config.redirectUris, origin)) allowOrigin?.();
            const scopes = new Set(token.scope.split(" "));
            const claims = OIDC_SUPPORTED_SCOPES.flatMap((scope) =>
              scopes.has(scope) ? userInfoClaimsByScope[scope] : [],
            );
            return createSubjectProjection(sessions, options.subjectFacts).resolve(
              {
                subjectIdentifier: observation.subject.subjectIdentifier,
                clientCode: token.clientId,
                selection: {
                  catalogVersion: SUBJECT_CLAIM_CATALOG.version,
                  optionalClaims: claims,
                },
              },
              observation.subject,
            );
          });
        },
      };
    },
  };
}
export type OidcTokens = ReturnType<typeof createOidcTokensCore>;
