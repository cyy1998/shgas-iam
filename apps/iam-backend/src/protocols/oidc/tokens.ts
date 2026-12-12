import { randomUUID } from "node:crypto";
import type {
  ClientSnapshotReader,
  ClientSnapshotValue,
  createClientSecretAuthenticator,
} from "@backend/identity/client-snapshot";
import {
  matchesRefreshFamilySession,
  type OnlineRefreshIssuanceLifetime,
  resolveOnlineRefreshLifetimes,
} from "@backend/identity/refresh-token-family";
import type {
  ClientSessionObservation,
  ClientSessionTarget,
  RevocationObservation,
  RevocationResult,
  SessionKernel,
} from "@backend/identity/session-kernel";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import { requireSubjectAccessOperation, SubjectAccessDisabledError } from "@backend/identity/subject-access";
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
  OidcTokenEndpointAuthMethod,
  SubjectClaim,
} from "@iam/contracts-core";
import type { OptionalSubjectClaim, SubjectFactsSnapshot } from "@iam/contracts-core/subject-projection";
import { createPermittedClientSubjectProjectionService } from "@iam/contracts-core/subject-projection";
import { z } from "zod";
import { createOidcClientAuthRateLimiter } from "./client-auth-rate-limit";
import type { OidcExchangeEffect, OidcFamilyRevocationStatus } from "./errors";
import { OidcExchangeFailure, OidcProtocolError, OidcStateUnavailableError } from "./errors";
import { executeOidcRefreshToken } from "./refresh";
import { createOidcRefreshTokenState } from "./refresh-token-state";
import type { OidcSigningPort } from "./signing";
import type { OidcCodeRecord, OidcStateRedis } from "./state";
import { codeDigest, codeRecordSchema, createOidcState, digest, parseOidcCode, randomHandle } from "./state";
import type { OidcTokenRecord } from "./token-state";
import { createOidcTokenState } from "./token-state";
import type { OidcTokenResponse } from "./wire";

export interface OidcTokenOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
  credentials: ReturnType<typeof createClientSecretAuthenticator>;
  subjectFacts: { read: (subjectIdentifier: string) => Promise<SubjectFactsSnapshot | null> };
  signing: OidcSigningPort;
  redis: OidcStateRedis;
  namespace: string;
  clientAuthRateLimit?: { limit?: number; windowSeconds?: number };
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

export function createOidcTokens(options: OidcTokenOptions) {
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
  const codes = createOidcState(options.redis, options.namespace);
  const clientAuthRateLimiter = createOidcClientAuthRateLimiter({
    redis: options.redis,
    namespace: options.namespace,
    ...options.clientAuthRateLimit,
  });
  const tokens = createOidcTokenState(options.redis, options.namespace);
  const refreshTokens = createOidcRefreshTokenState(options.redis, options.namespace, tokens.keyPrefix, graceWindowMs);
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
      async function permitted({ userSessionId, clientSessionId, clientId }: ClientSessionTarget) {
        const resolved = await sessions.resolveClientSessionForUse({ userSessionId, clientSessionId, clientId });
        if (resolved.status === "corrupt") throw new OidcStateUnavailableError("corrupt");
        if (resolved.status !== "resolved") throw invalidGrant();
        const root = resolved.value.userSession;
        try {
          await operation.acquireForSession({
            principalSessionId: root.userSessionId,
            subjectIdentifier: root.subjectIdentifier,
            subjectContext: root.subjectContext,
          });
        } catch (error) {
          if (error instanceof SubjectAccessDisabledError) throw invalidGrant();
          throw error;
        }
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
        if (scopes.has("profile")) claims.push(SubjectClaim.ProfileUsername, SubjectClaim.ProfileName);
        if (scopes.has("phone")) claims.push(SubjectClaim.ProfilePhone);
        const subject = await projection.resolve(
          {
            subjectIdentifier: observed.userSession.subjectIdentifier,
            clientCode: observed.clientSession.clientId,
            selection: { catalogVersion: 3, optionalClaims: claims },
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
        const record: OidcTokenRecord = {
          issuer,
          version: 1,
          purpose: "oidc_access",
          id: randomUUID(),
          digest: digest(bearer),
          clientId: observed.clientSession.clientId,
          userSessionId: observed.userSession.userSessionId,
          clientSessionId: observed.clientSession.clientSessionId,
          userSessionInstance: observed.userSession.instance,
          clientSessionInstance: observed.clientSession.instance,
          scope,
          issuedAt: lifetime.issuedAt,
          expiresAt: lifetime.expiresAt,
        };
        const response: OidcTokenResponse = {
          access_token: bearer,
          token_type: "Bearer",
          expires_in: lifetime.remainingSeconds,
          id_token: idToken,
          scope,
        };
        return { record, response };
      }

      async function compensate(
        prepared: Awaited<ReturnType<typeof prepareTokens>>,
        observation: RevocationObservation | ClientSessionObservation,
        removeFamily?: () => Promise<OidcFamilyRevocationStatus>,
      ): Promise<OidcExchangeEffect> {
        const [status, familyStatus] = await Promise.all([
          bounded(() => tokens.remove(prepared.response.access_token, prepared.record), "unknown"),
          removeFamily && bounded(removeFamily, "unknown"),
        ]);
        if (status === "unknown" || familyStatus === "unknown") {
          const target =
            "target" in observation
              ? observation.target
              : {
                  kind: "clientSession" as const,
                  id: observation.clientSession.clientSessionId,
                  instance: observation.clientSession.instance,
                  userSessionId: observation.clientSession.userSessionId,
                  subjectIdentifier: observation.clientSession.subjectIdentifier,
                  clientId: observation.clientSession.clientId,
                };
          const revocation = await bounded<RevocationResult>(() => sessions.revokeObservedClientSession(observation), {
            target,
            status: "unknown",
          });
          return { kind: "client_session_revoked", revocation };
        }
        return familyStatus === undefined
          ? { kind: "token_compensated", status }
          : { kind: "refresh_family_compensated", status, familyStatus };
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
        const root = await sessions.observeUserSessionForRevocation(target.userSessionId);
        const located = await sessions.observeClientSessionForRevocation(target);
        if (root.status === "corrupt" || located.status === "corrupt") throw new OidcStateUnavailableError("corrupt");
        if (
          root.status !== "resolved" ||
          located.status !== "resolved" ||
          root.value.target.subjectIdentifier !== located.value.target.subjectIdentifier
        ) {
          throw invalidGrant();
        }
        let taken: Awaited<ReturnType<typeof codes.takeCode>>;
        try {
          taken = await codes.takeCode(input.clientId, identity);
        } catch (failure) {
          throw new OidcExchangeFailure(failure, "unknown", { kind: "none" });
        }
        if (taken.kind === "missing") {
          throw new OidcExchangeFailure(invalidGrant(), "missing", { kind: "none" });
        }
        if (taken.kind === "replayed") {
          if (taken.issuer !== undefined && taken.issuer !== issuer) {
            throw new OidcExchangeFailure(invalidGrant(), "missing", { kind: "none" });
          }
          const familyId = taken.issuer === issuer ? taken.refreshFamilyId : undefined;
          const [tokenOutcome, familyStatus] = await Promise.all([
            bounded(() => tokens.revokeByDigest(taken.tokenDigest, issuer), "unknown"),
            familyId === undefined
              ? undefined
              : bounded(async () => (await refreshTokens.revokeFamily(familyId)).kind, "unknown"),
          ]);
          if (tokenOutcome === "mismatch") {
            throw new OidcExchangeFailure(invalidGrant(), "missing", { kind: "none" });
          }
          throw new OidcExchangeFailure(
            invalidGrant(),
            "missing",
            familyStatus === undefined
              ? { kind: "replay_token_revoked", status: tokenOutcome }
              : { kind: "code_replay_family_revoked", status: tokenOutcome, familyStatus },
          );
        }

        let code: OidcCodeRecord;
        try {
          code = codeRecordSchema.parse(JSON.parse(taken.raw));
        } catch {
          throw new OidcExchangeFailure(new OidcStateUnavailableError("corrupt"), "corrupt", { kind: "none" });
        }
        let prepared: Awaited<ReturnType<typeof prepareTokens>> | undefined;
        let removeFamily: (() => Promise<OidcFamilyRevocationStatus>) | undefined;
        try {
          if (
            codeDigest(code.clientId, code) !== codeDigest(input.clientId, identity) ||
            code.clientId !== input.clientId ||
            code.userSessionInstance !== root.value.target.instance ||
            code.clientSessionInstance !== located.value.target.instance ||
            code.issuedAt > taken.now ||
            code.expiresAt <= taken.now ||
            code.expiresAt <= code.issuedAt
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
          const observed = await permitted(target);
          if (
            !matchesRefreshFamilySession(code, observed) ||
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

          prepared = await prepareTokens(observed, code.scope, lifetime, code.nonce);
          const { record, response } = prepared;
          await tokens.save(response.access_token, record);
          let familyId: string | undefined;
          if (refreshLifetime) {
            const id = randomUUID();
            const bearer = refreshTokens.generateBearer();
            removeFamily = async () => {
              const result = await refreshTokens.compensateIssuedFamily(id, bearer);
              return result.kind === "mismatch" ? "unknown" : result.kind;
            };
            const issued = await refreshTokens.issueFamily({
              familyId: id,
              clientId: record.clientId,
              userSessionId: record.userSessionId,
              clientSessionId: record.clientSessionId,
              userSessionInstance: record.userSessionInstance,
              clientSessionInstance: record.clientSessionInstance,
              refreshToken: bearer,
              metadata: {
                issuer,
                scope: record.scope,
                authTime: String(observed.userSession.authTime),
                amr: JSON.stringify(observed.userSession.amr),
              },
              currentAccessDigest: record.digest,
              currentAccessExpiresAt: lifetime.expiresAt,
              expiresAt: refreshLifetime.expiresAt,
              replayRetentionExpiresAt: observed.userSession.expiresAt,
            });
            if (issued.kind === "expired") throw invalidGrant();
            familyId = id;
            response.refresh_token = bearer;
          }
          await codes.saveCodeTombstone(code, record.digest, familyId);
          return await deliver(response);
        } catch (failure) {
          const effect = prepared ? await compensate(prepared, located.value, removeFamily) : { kind: "none" as const };
          throw new OidcExchangeFailure(failure, "consumed", effect);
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
          compensate,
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
          const deliverAndClear: Deliver<T> =
            input.authentication === OidcTokenEndpointAuthMethod.None
              ? deliver
              : async (response) => {
                  const delivered = await deliver(response);
                  await clientAuthRateLimiter.clear(input.clientId, input.clientIp);
                  return delivered;
                };
          if (input.grantType === "authorization_code") return await exchangeCode(input, config, deliverAndClear);
          if (input.grantType === "refresh_token") return await exchangeRefreshToken(input, config, deliverAndClear);
          throw new OidcProtocolError("unsupported_grant_type", "Grant type is not supported");
        },
        async resolveAccessToken(bearer: string) {
          const record = await tokens.read(bearer);
          if (!record || record.issuer !== issuer) throw invalidGrant();
          const snapshot = await options.clients.acquire(record.clientId);
          if (snapshot.kind !== "present" || snapshot.value.clientCode !== record.clientId) throw invalidGrant();
          const config = accept(snapshot.value);
          const observation = await permitted({
            userSessionId: record.userSessionId,
            clientSessionId: record.clientSessionId,
            clientId: record.clientId,
          });
          if (!matchesRefreshFamilySession(record, observation)) throw invalidGrant();
          return { token: Object.freeze({ ...record }), observation, config };
        },
      };
    },
  };
}
export type OidcTokens = ReturnType<typeof createOidcTokens>;
