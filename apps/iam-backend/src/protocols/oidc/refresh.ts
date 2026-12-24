import { revokeRefreshOnReplay, rotateAndDeliver } from "@backend/identity/refresh-token-family/delivery";
import {
  type OnlineRefreshIssuanceLifetime,
  type OnlineRefreshSessionPort,
  resolveRotationLifetimes,
} from "@backend/identity/refresh-token-family/online-session";
import type { AuthenticatedClient, SessionScope } from "@backend/identity/session-kernel/core";
import { type ClientSsoConfig, type ClientSsoProtocol, isClientSsoRefreshTokenEnabled } from "@iam/contracts-core";
import type { RefreshDefaults } from "../code-exchange-policy";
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
  defaults: RefreshDefaults;
  prepareTokens: (
    observed: AuthenticatedClient,
    scope: string,
    lifetime: OnlineRefreshIssuanceLifetime,
    nonce: undefined,
    authentication: { authTime: number; amr: readonly string[] },
  ) => Promise<OidcPreparedTokens>;
  deliver: (response: OidcTokenResponse) => Promise<T> | T;
}): Promise<T> {
  const { issuer, input, config, sessions, refreshTokens, defaults, prepareTokens, deliver } = deps;
  const { graceWindowMs, failureEffectTimeoutMs } = defaults;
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
    const outcome = await revokeRefreshOnReplay(refreshTokens, refreshToken, clientId, failureEffectTimeoutMs);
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
  const lifetimes = await resolveRotationLifetimes(sessions, observed, { ...defaults, overrides: config.refreshToken });
  if (!lifetimes) throw invalidGrant();

  const prepared = await prepareTokens(observed, scope, lifetimes.access, undefined, {
    authTime: family.metadata.authTime,
    amr: family.metadata.amr,
  });

  const newRefreshToken = refreshTokens.generateBearer();
  const response = { ...prepared.response, refresh_token: newRefreshToken };
  const canonicalScope = [...new Set(scope.split(" ").filter(Boolean))].sort().join(" ");
  const result = await rotateAndDeliver(
    refreshTokens,
    {
      familyId: family.familyId,
      clientCode: clientId,
      clientTtlSeconds: lifetimes.clientTtlSeconds,
      refreshTtlSeconds: lifetimes.refresh.remainingSeconds,
      graceWindowMs,
      oldRefreshToken: refreshToken,
      newRefreshToken,
      access: { protocol: "oidc", issuer, scope, bearer: response.access_token, ttlSeconds: response.expires_in },
      graceFingerprint: `${issuer}|${canonicalScope}`,
      gracePayload: response,
      onIssued: response.id_token ? (tx, id) => sessions.recordOidcIssuer(id, issuer, tx) : undefined,
    },
    failureEffectTimeoutMs,
    deliver,
  );
  switch (result.kind) {
    case "delivered":
      return result.value;
    case "store_failed":
      throw new OidcExchangeFailure(result.error, "unknown", { kind: "none" });
    case "replayed":
      throw new OidcExchangeFailure(invalidGrant(), "consumed", {
        kind: "replay_family_revoked",
        status: result.status,
      });
    case "delivery_retriable":
      throw new OidcExchangeFailure(result.error, "consumed", { kind: "refresh_delivery_retriable" });
    case "delivery_compensated":
      throw new OidcExchangeFailure(result.error, "consumed", {
        kind: "refresh_family_compensated",
        status: result.status,
        familyStatus: result.status,
      });
    case "invalid":
    case "grace_conflict":
      throw invalidGrant();
  }
}
