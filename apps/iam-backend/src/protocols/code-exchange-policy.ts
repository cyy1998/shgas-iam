import { resolveOnlineRefreshLifetimes } from "@backend/identity/refresh-token-family/online-session";
import type { AuthenticatedClient, SessionResolution, SessionScope } from "@backend/identity/session-kernel/core";
import type { CodeRow, SessionDb } from "@backend/identity/session-kernel/postgres";
import { type ClientSsoConfig, isClientSsoRefreshTokenEnabled } from "@iam/contracts-core";
import { z } from "zod";

export async function resolveCodeSession(
  sessions: Pick<SessionScope, "authenticateClient">,
  tx: SessionDb,
  row: CodeRow,
): Promise<SessionResolution<AuthenticatedClient> | { status: "code_outlives_session" }> {
  const { userSessionId, clientSessionId, clientCode } = row;
  const resolved = await sessions.authenticateClient({ userSessionId, clientSessionId, clientId: clientCode }, tx);
  if (resolved.status !== "resolved") return resolved;
  const { userSession, clientSession } = resolved.value;
  if (row.expiresAt.getTime() > Math.min(userSession.expiresAt, clientSession.expiresAt)) {
    return { status: "code_outlives_session" };
  }
  return resolved;
}

export interface TokenPolicyOptions {
  tokenTtlSeconds: number;
  refreshAccessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
  refreshTokenGraceWindowMs?: number;
  failureEffectTimeoutMs?: number;
}

export function tokenPolicyDefaults(options: TokenPolicyOptions) {
  const ttl = z.int().positive();
  const timeout = z.int().min(1).max(5_000);
  const tokenTtlSeconds = ttl.parse(options.tokenTtlSeconds);
  return {
    tokenTtlSeconds,
    refresh: {
      accessTtlSeconds: ttl.parse(options.refreshAccessTokenTtlSeconds ?? Math.min(900, tokenTtlSeconds)),
      refreshTtlSeconds: ttl.parse(options.refreshTokenTtlSeconds ?? 86_400),
      graceWindowMs: options.refreshTokenGraceWindowMs ?? 5_000,
      failureEffectTimeoutMs: timeout.parse(options.failureEffectTimeoutMs ?? 1_000),
    },
  };
}

export type RefreshDefaults = ReturnType<typeof tokenPolicyDefaults>["refresh"];

export async function resolveCodeLifetimes(
  sessions: Pick<SessionScope, "getIssuanceLifetime">,
  observation: AuthenticatedClient,
  config: ClientSsoConfig,
  defaults: ReturnType<typeof tokenPolicyDefaults>,
) {
  if (isClientSsoRefreshTokenEnabled(config)) {
    return resolveOnlineRefreshLifetimes(sessions, observation, {
      ...defaults.refresh,
      overrides: config.refreshToken,
    });
  }
  const access = await sessions.getIssuanceLifetime(observation, defaults.tokenTtlSeconds);
  return access.remainingSeconds > 0 ? { access, refresh: undefined } : null;
}
