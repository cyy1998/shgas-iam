import type {
  ClientSnapshotReader,
  ClientSnapshotValue,
  createClientSecretAuthenticator,
} from "@backend/identity/client-snapshot";
import {
  type OnlineRefreshIssuanceLifetime,
  resolveOnlineRefreshLifetimes,
} from "@backend/identity/refresh-token-family/online-session";
import type {
  ClientSessionObservation,
  ClientSessionTarget,
  SessionKernel,
} from "@backend/identity/session-kernel/core";
import type { SubjectAccessOperation } from "@backend/identity/subject-access/core";
import { requireSubjectAccessOperation } from "@backend/identity/subject-access/core";
import { verifyPkceS256 } from "@backend/platform/runtime/pkce";
import {
  ClientCodeSchema,
  ClientSsoProtocol,
  ClientStatus,
  getClientSsoTokenEndpointAuthMethod,
  isClientSsoPkceRequired,
  isClientSsoRefreshTokenEnabled,
  matchesRegisteredOidcOrigin,
  OidcClientType,
  OidcScope,
  OidcTokenEndpointAuthMethod,
  SubjectClaim,
} from "@iam/contracts-core";
import type { OptionalSubjectClaim, SubjectFactsSnapshot } from "@iam/contracts-core/subject-projection";
import {
  createPermittedClientSubjectProjectionService,
  SUBJECT_CLAIM_CATALOG,
} from "@iam/contracts-core/subject-projection";
import { z } from "zod";
import { OidcExchangeFailure, OidcProtocolError, OidcStateUnavailableError } from "./errors";
import type { OidcProtocolStores } from "./ports";
import { executeOidcRefreshToken } from "./refresh";
import type { OidcSigningPort } from "./signing";

import type { OidcTokenResponse } from "./wire";
import { codeDigest, codeRecordSchema, parseOidcCode, randomHandle } from "./wire";

export interface OidcTokenCoreOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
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

export type OidcTokenInput = OidcTokenClientAuthentication & {
  clientId: string;
  code?: string;
  grantType: string;
  refreshToken?: string;
  scope?: string;
  redirectUri?: string;
  codeVerifier?: string;
  invalidParameters?: boolean;
  origin?: string;
  allowOrigin?: () => void;
};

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
  const projection = createPermittedClientSubjectProjectionService<SubjectAccessOperation>({
    subjectFacts: options.subjectFacts,
    assertPermission: (operation, subject) => requireSubjectAccessOperation(operation).requirePermission(subject),
  });
  return {
    jwks: options.signing.jwks,
    discovery: (issuer: string) => ({
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      token_endpoint_auth_methods_supported: Object.values(OidcTokenEndpointAuthMethod),
      id_token_signing_alg_values_supported: ["RS256"],
    }),
    forOperation(operation: SubjectAccessOperation, issuer: string) {
      requireSubjectAccessOperation(operation);
      const sessions = options.kernel.forOperation(operation);
      async function permitted({ userSessionId, clientSessionId, clientId }: ClientSessionTarget, scope = sessions) {
        const resolved = await scope.resolveClientSessionForUse({ userSessionId, clientSessionId, clientId });
        if (resolved.status !== "resolved") throw invalidGrant();
        await operation.acquireForSession(resolved.value);
        return resolved.value;
      }
      async function prepareTokens(
        observed: ClientSessionObservation,
        scope: string,
        lifetime: OnlineRefreshIssuanceLifetime,
        nonce?: string,
        authentication: { authTime: number; amr: readonly string[] } = {
          authTime: observed.userSession.authTime,
          amr: observed.userSession.amr,
        },
      ) {
        const claims: OptionalSubjectClaim[] = [];
        const scopes = new Set(scope.split(" "));
        if (scopes.has(OidcScope.Profile)) claims.push(SubjectClaim.ProfileUsername, SubjectClaim.ProfileName);
        if (scopes.has(OidcScope.Phone)) claims.push(SubjectClaim.ProfilePhone);
        const subject = await projection.resolve(
          {
            subjectIdentifier: observed.userSession.subjectIdentifier,
            clientCode: observed.clientSession.clientId,
            selection: { catalogVersion: SUBJECT_CLAIM_CATALOG.version, optionalClaims: claims },
          },
          operation,
        );
        const idToken = await options.signing.sign({
          sub: subject.subjectIdentifier,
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
        const bearer = `oa_${randomHandle()}`;
        const response: OidcTokenResponse = {
          access_token: bearer,
          token_type: "Bearer",
          expires_in: lifetime.remainingSeconds,
          id_token: idToken,
          scope,
        };
        return { response };
      }

      async function exchangeCode<T>(input: OidcTokenInput, config: OidcConfig, deliver: Deliver<T>) {
        if (!input.code) throw new OidcProtocolError("invalid_request", "code is required");
        if (!input.redirectUri) throw new OidcProtocolError("invalid_request", "redirect_uri is required");
        if (!z.url().safeParse(input.redirectUri).success)
          throw new OidcProtocolError("invalid_request", "redirect_uri is invalid");
        const identity = parseOidcCode(input.code);
        if (!identity) throw invalidGrant();
        const target = {
          userSessionId: identity.userSessionId,
          clientSessionId: identity.clientSessionId,
          clientId: input.clientId,
        };
        if (!(await sessions.hasClientBinding(target))) throw invalidGrant();
        try {
          const taken = await exchange(
            {
              protocol: "oidc",
              clientCode: input.clientId,
              expectedIssuer: issuer,
              codeDigest: Buffer.from(codeDigest(input.clientId, identity), "hex"),
            },
            async (tx, row) => {
              const parsed = codeRecordSchema.safeParse({ ...row.payload, codeId: identity.codeId });
              if (!parsed.success)
                throw new OidcExchangeFailure(new OidcStateUnavailableError("corrupt"), "corrupt", { kind: "none" });
              const code = parsed.data;
              if (
                codeDigest(code.clientId, code) !== codeDigest(input.clientId, identity) ||
                code.clientId !== input.clientId ||
                code.issuedAt !== row.issuedAt.getTime() ||
                code.expiresAt !== row.expiresAt.getTime()
              ) {
                throw invalidGrant();
              }
              if (code.issuer !== issuer) throw invalidGrant();
              if (code.codeChallenge !== undefined) {
                if (!input.codeVerifier) throw new OidcProtocolError("invalid_request", "code_verifier is required");
                if (!verifyPkceS256(input.codeVerifier, code.codeChallenge)) throw invalidGrant();
              } else if (input.codeVerifier !== undefined || isClientSsoPkceRequired(config)) {
                throw invalidGrant();
              }
              if (input.redirectUri !== code.redirectUri) throw invalidGrant();
              const observed = await permitted(target, options.kernel.forOperation(operation, tx));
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

              const { response } = await prepareTokens(observed, code.scope, lifetime, code.nonce);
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
                deliver: async () => deliver(response),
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

      async function exchangeRefreshToken<T>(input: OidcTokenInput, config: OidcConfig, deliver: Deliver<T>) {
        return await executeOidcRefreshToken({
          issuer,
          input,
          config,
          sessions,
          refreshTokens,
          defaults: { accessTtlSeconds: refreshAccessTtl, refreshTtlSeconds: refreshTtl, graceWindowMs },
          bounded,
          permitted,
          prepareTokens,
          deliver,
        });
      }

      return {
        async exchange<T>(input: OidcTokenInput, deliver: Deliver<T>): Promise<T> {
          if (input.authentication !== OidcTokenEndpointAuthMethod.None) {
            const blocked = await clientAuthRateLimiter.checkBlocked(input.clientId, input.clientIp);
            if (blocked.blocked) {
              throw new OidcProtocolError(
                "invalid_client",
                "Client authentication failed",
                429,
                undefined,
                false,
                "client_auth_rate_limited",
                blocked.retryAfterSeconds,
              );
            }
          }
          const invalidClientStatus =
            input.authentication === OidcTokenEndpointAuthMethod.ClientSecretBasic ? 401 : 400;
          let client: ClientSnapshotValue;
          try {
            if (!ClientCodeSchema.safeParse(input.clientId).success)
              throw new OidcProtocolError("invalid_client", "Client authentication failed", invalidClientStatus);
            const snapshot = await options.clients.acquire(input.clientId);
            if (snapshot.kind !== "present" || snapshot.value.clientCode !== input.clientId)
              throw new OidcProtocolError("invalid_client", "Client authentication failed", invalidClientStatus);
            const snapshotConfig = snapshot.value.ssoConfig;
            const publicClient =
              snapshotConfig?.protocol === ClientSsoProtocol.Oidc &&
              snapshotConfig.clientType === OidcClientType.Public;
            if (publicClient && matchesRegisteredOidcOrigin(snapshotConfig.redirectUris, input.origin)) {
              input.allowOrigin?.();
            }
            const requiredMethod =
              snapshotConfig?.protocol === ClientSsoProtocol.Oidc
                ? getClientSsoTokenEndpointAuthMethod(snapshotConfig)
                : OidcTokenEndpointAuthMethod.ClientSecretBasic;
            if (input.authentication !== requiredMethod) {
              throw new OidcProtocolError(
                "invalid_client",
                "Client authentication method is not allowed",
                invalidClientStatus,
              );
            }
            if (!publicClient) {
              if (!input.clientSecret)
                throw new OidcProtocolError("invalid_client", "Client authentication failed", invalidClientStatus);
              const authenticated = await options.credentials.authenticate(input.clientId, input.clientSecret);
              if (!authenticated || authenticated.clientCode !== input.clientId)
                throw new OidcProtocolError("invalid_client", "Client authentication failed", invalidClientStatus);
            }
            client = snapshot.value;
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
          const config = accept(client);
          if (input.invalidParameters) throw new OidcProtocolError("invalid_request", "Invalid token parameters");
          if (!input.grantType) throw new OidcProtocolError("invalid_request", "grant_type is required");
          if (input.grantType === "authorization_code") return await exchangeCode(input, config, deliver);
          const deliverAndClear: Deliver<T> =
            input.authentication === OidcTokenEndpointAuthMethod.None
              ? deliver
              : async (response) => {
                  const delivered = await deliver(response);
                  await clientAuthRateLimiter.clear(input.clientId, input.clientIp);
                  return delivered;
                };
          if (input.grantType === "refresh_token") return await exchangeRefreshToken(input, config, deliverAndClear);
          throw new OidcProtocolError("unsupported_grant_type", "Grant type is not supported");
        },
        async resolveAccessToken(bearer: string) {
          const verified = await sessions.verifyAccessToken({ bearer, protocol: "oidc", expectedIssuer: issuer });
          if (!verified?.token.scope) throw invalidGrant();
          const { observation } = verified;
          const { clientId } = observation.clientSession;
          const snapshot = await options.clients.acquire(clientId);
          if (snapshot.kind !== "present" || snapshot.value.clientCode !== clientId) throw invalidGrant();
          const config = accept(snapshot.value);
          await operation.acquireForSession(observation);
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
        },
      };
    },
  };
}
export type OidcTokens = ReturnType<typeof createOidcTokensCore>;
