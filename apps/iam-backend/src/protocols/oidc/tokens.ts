import { randomUUID } from "node:crypto";
import type {
  ClientSnapshotReader,
  ClientSnapshotValue,
  createClientSecretAuthenticator,
} from "@backend/identity/client-snapshot";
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
import type { OidcExchangeEffect, OidcFamilyRevocationStatus } from "./errors";
import { OidcExchangeFailure, OidcProtocolError, OidcStateUnavailableError } from "./errors";
import { createOidcRefreshTokenState } from "./refresh-token-state";
import type { OidcSigningPort } from "./signing";
import type { OidcCodeRecord, OidcStateRedis } from "./state";
import { codeDigest, codeRecordSchema, createOidcState, digest, parseOidcCode, randomHandle } from "./state";
import type { OidcTokenRecord } from "./token-state";
import { createOidcTokenState, tokenRecordSchema } from "./token-state";
import type { OidcTokenResponse } from "./wire";

export interface OidcTokenOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
  credentials: ReturnType<typeof createClientSecretAuthenticator>;
  subjectFacts: { read: (subjectIdentifier: string) => Promise<SubjectFactsSnapshot | null> };
  signing: OidcSigningPort;
  redis: OidcStateRedis;
  namespace: string;
  tokenTtlSeconds: number;
  refreshAccessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
  refreshTokenGraceWindowMs?: number;
  failureEffectTimeoutMs?: number;
}
export interface OidcTokenInput {
  clientId: string;
  authentication: `${OidcTokenEndpointAuthMethod}`;
  clientSecret?: string;
  code?: string;
  grantType: string;
  refreshToken?: string;
  scope?: string;
  redirectUri?: string;
  codeVerifier?: string;
  invalidParameters?: boolean;
  origin?: string;
  allowOrigin?: () => void;
}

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
function matches(
  record: Pick<
    OidcTokenRecord,
    "userSessionId" | "clientSessionId" | "userSessionInstance" | "clientSessionInstance" | "clientId"
  >,
  observation: ClientSessionObservation,
) {
  return (
    record.userSessionId === observation.userSession.userSessionId &&
    record.clientSessionId === observation.clientSession.clientSessionId &&
    record.userSessionInstance === observation.userSession.instance &&
    record.clientSessionInstance === observation.clientSession.instance &&
    record.clientId === observation.clientSession.clientId
  );
}

function refreshScope(grantedScope: string, allowedScopes: readonly string[], requestedScope?: string) {
  const granted = new Set(grantedScope.split(" ").filter(Boolean));
  const allowed = new Set(allowedScopes);
  const scopes =
    requestedScope === undefined
      ? [...granted].filter((scope) => allowed.has(scope))
      : [...new Set(requestedScope.split(" ").filter(Boolean))];
  if (!scopes.includes("openid") || scopes.some((scope) => !granted.has(scope) || !allowed.has(scope))) {
    throw new OidcProtocolError("invalid_scope", "Requested scope is not permitted for this grant");
  }
  return scopes.join(" ");
}

type OidcConfig = ReturnType<typeof accept>;
type IssuanceLifetime = { issuedAt: number; expiresAt: number; remainingSeconds: number };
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
  const tokens = createOidcTokenState(options.redis, options.namespace);
  const refreshTokens = createOidcRefreshTokenState(options.redis, options.namespace, graceWindowMs);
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
        lifetime: IssuanceLifetime,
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

        let prepared: Awaited<ReturnType<typeof prepareTokens>> | undefined;
        let removeFamily: (() => Promise<OidcFamilyRevocationStatus>) | undefined;
        try {
          let code: OidcCodeRecord;
          try {
            code = codeRecordSchema.parse(JSON.parse(taken.raw));
          } catch {
            throw new OidcStateUnavailableError("corrupt");
          }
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
            !matches(code, observed) ||
            code.expiresAt > observed.userSession.expiresAt ||
            code.expiresAt > observed.clientSession.expiresAt
          ) {
            throw invalidGrant();
          }
          const refreshEnabled = isClientSsoRefreshTokenEnabled(config);
          const effectiveRefreshTtl = config.refreshToken?.ttlSeconds ?? refreshTtl;
          const effectiveAccessTtl = refreshEnabled
            ? Math.min(config.refreshToken?.accessTokenTtlSeconds ?? refreshAccessTtl, effectiveRefreshTtl)
            : ttl;
          const lifetime = await sessions.getIssuanceLifetime(observed, effectiveAccessTtl);
          if (lifetime.remainingSeconds <= 0) throw invalidGrant();
          const refreshLifetime = refreshEnabled
            ? await sessions.getIssuanceLifetime(observed, effectiveRefreshTtl)
            : undefined;
          if (refreshLifetime && refreshLifetime.remainingSeconds <= 0) throw invalidGrant();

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
        if (!isClientSsoRefreshTokenEnabled(config)) {
          throw new OidcProtocolError("unauthorized_client", "Refresh token is not enabled for this client");
        }
        const { refreshToken, clientId } = input;
        if (!refreshToken) throw new OidcProtocolError("invalid_request", "refresh_token is required");
        if (input.code !== undefined || input.redirectUri !== undefined || input.codeVerifier !== undefined) {
          throw new OidcProtocolError("invalid_request", "Authorization code parameters are not allowed for refresh");
        }

        const inspected = await refreshTokens.inspect(refreshToken, clientId);
        if (inspected.kind !== "active" && inspected.kind !== "grace_eligible" && inspected.kind !== "replayed") {
          throw invalidGrant();
        }
        const { family } = inspected;
        if (family.metadata.issuer !== issuer) throw invalidGrant();
        if (inspected.kind === "replayed") {
          const outcome = await bounded(
            async () => (await refreshTokens.revokeOnReplay(refreshToken, clientId)).kind,
            "unknown",
          );
          const status =
            outcome === "mismatch" || outcome === "active" || outcome === "grace_eligible" ? "unknown" : outcome;
          throw new OidcExchangeFailure(invalidGrant(), "consumed", { kind: "replay_family_revoked", status });
        }

        const scope = refreshScope(family.metadata.scope, config.allowedScopes, input.scope);
        let observed = await permitted(family);
        if (!matches(family, observed)) throw invalidGrant();
        if (inspected.kind === "active") {
          const renewed = await sessions.renewClientSession(observed);
          if (renewed.status === "corrupt") throw new OidcStateUnavailableError("corrupt");
          if (renewed.status !== "renewed") throw invalidGrant();
          observed = renewed.value;
        }
        const effectiveRefreshTtl = config.refreshToken?.ttlSeconds ?? refreshTtl;
        const effectiveAccessTtl = Math.min(
          config.refreshToken?.accessTokenTtlSeconds ?? refreshAccessTtl,
          effectiveRefreshTtl,
        );
        const lifetime = await sessions.getIssuanceLifetime(observed, effectiveAccessTtl);
        const refreshLifetime = await sessions.getIssuanceLifetime(observed, effectiveRefreshTtl);
        if (lifetime.remainingSeconds <= 0 || refreshLifetime.remainingSeconds <= 0) throw invalidGrant();

        const prepared = await prepareTokens(observed, scope, lifetime, undefined, {
          authTime: family.metadata.authTime,
          amr: family.metadata.amr,
        });
        const { record } = prepared;
        const newRefreshToken = refreshTokens.generateBearer();
        const response = { ...prepared.response, refresh_token: newRefreshToken };
        const canonicalScope = [...new Set(scope.split(" ").filter(Boolean))].sort().join(" ");
        let result: Awaited<ReturnType<typeof refreshTokens.rotateOrClaimGrace>>;
        try {
          result = await refreshTokens.rotateOrClaimGrace({
            familyId: family.familyId,
            clientId,
            userSessionInstance: record.userSessionInstance,
            clientSessionInstance: record.clientSessionInstance,
            oldRefreshToken: refreshToken,
            newRefreshToken,
            newAccessTokenDigest: record.digest,
            newAccessTokenValue: JSON.stringify(tokenRecordSchema.parse(record)),
            newAccessExpiresAt: lifetime.expiresAt,
            newRefreshExpiresAt: refreshLifetime.expiresAt,
            maxGraceExpiresAt: Math.floor(lifetime.expiresAt / 1000) * 1000,
            graceFingerprint: `${issuer}|${canonicalScope}`,
            nextMetadata: {
              issuer,
              scope: family.metadata.scope,
              authTime: String(family.metadata.authTime),
              amr: JSON.stringify(family.metadata.amr),
            },
            gracePayload: response,
          });
        } catch (failure) {
          throw new OidcExchangeFailure(failure, "unknown", { kind: "none" });
        }
        if (result.kind === "replayed") {
          throw new OidcExchangeFailure(invalidGrant(), "consumed", {
            kind: "replay_family_revoked",
            status: "revoked",
          });
        }
        if (result.kind !== "rotated" && result.kind !== "grace_hit") throw invalidGrant();
        try {
          return await deliver(result.kind === "grace_hit" ? result.payload : response);
        } catch (failure) {
          const effect =
            graceWindowMs > 0
              ? { kind: "refresh_delivery_retriable" as const }
              : await compensate(
                  prepared,
                  observed,
                  async () => (await refreshTokens.revokeFamily(family.familyId)).kind,
                );
          throw new OidcExchangeFailure(failure, "consumed", effect);
        }
      }

      return {
        async exchange<T>(input: OidcTokenInput, deliver: Deliver<T>): Promise<T> {
          if (!ClientCodeSchema.safeParse(input.clientId).success)
            throw new OidcProtocolError("invalid_client", "Client authentication failed", 401);
          const snapshot = await options.clients.acquire(input.clientId);
          if (snapshot.kind !== "present" || snapshot.value.clientCode !== input.clientId)
            throw new OidcProtocolError("invalid_client", "Client authentication failed", 401);
          // A selected Public OIDC client is the only none exception.
          // Switching away cannot bypass Secret authentication.
          const snapshotConfig = snapshot.value.ssoConfig;
          const publicClient =
            snapshotConfig?.protocol === ClientSsoProtocol.Oidc && snapshotConfig.clientType === OidcClientType.Public;
          if (publicClient && matchesRegisteredOidcOrigin(snapshotConfig.redirectUris, input.origin)) {
            input.allowOrigin?.();
          }
          const requiredMethod =
            snapshotConfig?.protocol === ClientSsoProtocol.Oidc
              ? getClientSsoTokenEndpointAuthMethod(snapshotConfig)
              : OidcTokenEndpointAuthMethod.ClientSecretBasic;
          if (input.authentication !== requiredMethod) {
            throw new OidcProtocolError("invalid_client", "Client authentication method is not allowed", 401);
          }
          if (!publicClient) {
            if (!input.clientSecret) throw new OidcProtocolError("invalid_client", "Client authentication failed", 401);
            const authenticated = await options.credentials.authenticate(input.clientId, input.clientSecret);
            if (!authenticated || authenticated.clientCode !== input.clientId)
              throw new OidcProtocolError("invalid_client", "Client authentication failed", 401);
          }
          const config = accept(snapshot.value);
          if (input.invalidParameters) throw new OidcProtocolError("invalid_request", "Invalid token parameters");
          if (!input.grantType) throw new OidcProtocolError("invalid_request", "grant_type is required");
          if (input.grantType === "authorization_code") return await exchangeCode(input, config, deliver);
          if (input.grantType === "refresh_token") return await exchangeRefreshToken(input, config, deliver);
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
          if (!matches(record, observation)) throw invalidGrant();
          return { token: Object.freeze({ ...record }), observation, config };
        },
      };
    },
  };
}
export type OidcTokens = ReturnType<typeof createOidcTokens>;
