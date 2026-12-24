import {
  type OnlineRefreshIssuanceLifetime,
  type OnlineRefreshSessionPort,
  resolveOnlineRefreshLifetimes,
} from "@backend/identity/refresh-token-family/online-session";
import type { AuthenticatedClient, SessionScope } from "@backend/identity/session-kernel/core";
import { type ClientSsoConfig, type ClientSsoProtocol, isClientSsoRefreshTokenEnabled } from "@iam/contracts-core";
import type { OidcExchangeEffect } from "./errors";
import { OidcExchangeFailure, OidcProtocolError } from "./errors";
import type { OidcProtocolStores } from "./ports";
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
  response: OidcTokenResponse;
}

function invalidGrant() {
  return new OidcProtocolError("invalid_grant", "Authorization grant is invalid");
}

export function effectiveRefreshScopes(grantedScope: string, allowedScopes: readonly string[]) {
  const allowed = new Set(allowedScopes);
  return [...new Set(grantedScope.split(" ").filter(Boolean))].filter((scope) => allowed.has(scope));
}

export function refreshScope(grantedScope: string, allowedScopes: readonly string[], requestedScope?: string) {
  const granted = new Set(grantedScope.split(" ").filter(Boolean));
  const allowed = new Set(allowedScopes);
  const scopes =
    requestedScope === undefined
      ? effectiveRefreshScopes(grantedScope, allowedScopes)
      : [...new Set(requestedScope.split(" ").filter(Boolean))];
  if (scopes.length === 0 || scopes.some((scope) => !granted.has(scope) || !allowed.has(scope))) {
    throw new OidcProtocolError("invalid_scope", "Requested scope is not permitted for this grant");
  }
  return scopes.join(" ");
}

export async function executeOidcRefreshToken<T>(deps: {
  issuer: string;
  input: OidcRefreshRequest;
  config: Extract<ClientSsoConfig, { protocol: ClientSsoProtocol.Oidc }>;
  sessions: OnlineRefreshSessionPort & Pick<SessionScope, "authenticateClient" | "recordOidcIssuer">;
  refreshTokens: OidcProtocolStores["refreshTokens"];
  defaults: { accessTtlSeconds: number; refreshTtlSeconds: number; graceWindowMs: number };
  bounded: <V>(effect: () => Promise<V>, fallback: V) => Promise<V>;
  prepareTokens: (
    observed: AuthenticatedClient,
    scope: string,
    lifetime: OnlineRefreshIssuanceLifetime,
    nonce: undefined,
    authentication: { authTime: number; amr: readonly string[] },
  ) => Promise<OidcPreparedTokens>;
  deliver: (response: OidcTokenResponse) => Promise<T> | T;
}): Promise<T> {
  const { issuer, input, config, sessions, refreshTokens, defaults, bounded, prepareTokens, deliver } = deps;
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
  const resolved = await sessions.authenticateClient({
    userSessionId: family.userSessionId,
    clientSessionId: family.clientSessionId,
    clientId,
  });
  if (resolved.status !== "resolved") throw invalidGrant();
  const observed = resolved.value;
  const clientTtlSeconds = await sessions.getClientTtlSeconds();
  const lifetimes = await resolveOnlineRefreshLifetimes(
    sessions,
    observed,
    {
      accessTtlSeconds: config.refreshToken?.accessTokenTtlSeconds ?? defaults.accessTtlSeconds,
      refreshTtlSeconds: config.refreshToken?.ttlSeconds ?? defaults.refreshTtlSeconds,
    },
    clientTtlSeconds,
  );
  if (!lifetimes) throw invalidGrant();

  const prepared = await prepareTokens(observed, scope, lifetimes.access, undefined, {
    authTime: family.metadata.authTime,
    amr: family.metadata.amr,
  });

  const newRefreshToken = refreshTokens.generateBearer();
  const response = { ...prepared.response, refresh_token: newRefreshToken };
  const canonicalScope = [...new Set(scope.split(" ").filter(Boolean))].sort().join(" ");
  let result: Awaited<ReturnType<typeof refreshTokens.rotateOrClaimGrace>>;
  try {
    result = await refreshTokens.rotateOrClaimGrace({
      familyId: family.familyId,
      clientCode: clientId,
      clientTtlSeconds,
      refreshTtlSeconds: lifetimes.refresh.remainingSeconds,
      graceWindowMs: defaults.graceWindowMs,
      oldRefreshToken: refreshToken,
      newRefreshToken,
      access: { protocol: "oidc", issuer, scope, bearer: response.access_token, ttlSeconds: response.expires_in },
      graceFingerprint: `${issuer}|${canonicalScope}`,
      gracePayload: response,
      onIssued: response.id_token ? (tx, id) => sessions.recordOidcIssuer(id, issuer, tx) : undefined,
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
    if (defaults.graceWindowMs > 0) {
      throw new OidcExchangeFailure(failure, "consumed", { kind: "refresh_delivery_retriable" });
    }
    const familyStatus = await bounded(async () => (await refreshTokens.revokeFamily(family.familyId)).kind, "unknown");
    const effect: OidcExchangeEffect = {
      kind: "refresh_family_compensated",
      status: familyStatus,
      familyStatus,
    };
    throw new OidcExchangeFailure(failure, "consumed", effect);
  }
}
