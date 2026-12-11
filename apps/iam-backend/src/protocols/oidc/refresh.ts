import {
  matchesRefreshFamilySession,
  type OnlineRefreshIssuanceLifetime,
  type OnlineRefreshSessionPort,
  renewOnlineRefreshSession,
  resolveOnlineRefreshLifetimes,
} from "@backend/identity/refresh-token-family";
import type { ClientSessionObservation, RevocationObservation } from "@backend/identity/session-kernel";
import { type ClientSsoConfig, type ClientSsoProtocol, isClientSsoRefreshTokenEnabled } from "@iam/contracts-core";
import type { OidcExchangeEffect, OidcFamilyRevocationStatus } from "./errors";
import { OidcExchangeFailure, OidcProtocolError, OidcStateUnavailableError } from "./errors";
import type { createOidcRefreshTokenState } from "./refresh-token-state";
import type { OidcTokenRecord } from "./token-state";
import { tokenRecordSchema } from "./token-state";
import type { OidcTokenResponse } from "./wire";

export interface OidcRefreshRequest {
  clientId: string;
  code?: string;
  redirectUri?: string;
  codeVerifier?: string;
  refreshToken?: string;
  scope?: string;
}

export interface OidcPreparedTokens {
  record: OidcTokenRecord;
  response: OidcTokenResponse;
}

function invalidGrant() {
  return new OidcProtocolError("invalid_grant", "Authorization grant is invalid");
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

export async function executeOidcRefreshToken<T>(deps: {
  issuer: string;
  input: OidcRefreshRequest;
  config: Extract<ClientSsoConfig, { protocol: ClientSsoProtocol.Oidc }>;
  sessions: OnlineRefreshSessionPort;
  refreshTokens: ReturnType<typeof createOidcRefreshTokenState>;
  defaults: { accessTtlSeconds: number; refreshTtlSeconds: number; graceWindowMs: number };
  bounded: <V>(effect: () => Promise<V>, fallback: V) => Promise<V>;
  permitted: (target: {
    userSessionId: string;
    clientSessionId: string;
    clientId: string;
  }) => Promise<ClientSessionObservation>;
  prepareTokens: (
    observed: ClientSessionObservation,
    scope: string,
    lifetime: OnlineRefreshIssuanceLifetime,
    nonce: undefined,
    authentication: { authTime: number; amr: readonly string[] },
  ) => Promise<OidcPreparedTokens>;
  compensate: (
    prepared: OidcPreparedTokens,
    observation: RevocationObservation | ClientSessionObservation,
    removeFamily?: () => Promise<OidcFamilyRevocationStatus>,
  ) => Promise<OidcExchangeEffect>;
  deliver: (response: OidcTokenResponse) => Promise<T> | T;
}): Promise<T> {
  const {
    issuer,
    input,
    config,
    sessions,
    refreshTokens,
    defaults,
    bounded,
    permitted,
    prepareTokens,
    compensate,
    deliver,
  } = deps;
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
    const status = outcome === "mismatch" || outcome === "active" || outcome === "grace_eligible" ? "unknown" : outcome;
    throw new OidcExchangeFailure(invalidGrant(), "consumed", { kind: "replay_family_revoked", status });
  }

  const scope = refreshScope(family.metadata.scope, config.allowedScopes, input.scope);
  const initialObserved = await permitted(family);
  if (!matchesRefreshFamilySession(family, initialObserved)) throw invalidGrant();
  const renewed = await renewOnlineRefreshSession(sessions, initialObserved, inspected.kind);
  if (renewed.kind === "corrupt") throw new OidcStateUnavailableError("corrupt");
  if (renewed.kind !== "ready") throw invalidGrant();
  const observed = renewed.observation;

  const lifetimes = await resolveOnlineRefreshLifetimes(sessions, observed, {
    accessTtlSeconds: config.refreshToken?.accessTokenTtlSeconds ?? defaults.accessTtlSeconds,
    refreshTtlSeconds: config.refreshToken?.ttlSeconds ?? defaults.refreshTtlSeconds,
  });
  if (!lifetimes) throw invalidGrant();

  const prepared = await prepareTokens(observed, scope, lifetimes.access, undefined, {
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
      newAccessExpiresAt: lifetimes.access.expiresAt,
      newRefreshExpiresAt: lifetimes.refresh.expiresAt,
      maxGraceExpiresAt: Math.floor(lifetimes.access.expiresAt / 1000) * 1000,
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
      defaults.graceWindowMs > 0
        ? { kind: "refresh_delivery_retriable" as const }
        : await compensate(prepared, observed, async () => (await refreshTokens.revokeFamily(family.familyId)).kind);
    throw new OidcExchangeFailure(failure, "consumed", effect);
  }
}
