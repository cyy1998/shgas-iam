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

export interface TokenLifetimeOptions {
  tokenTtlSeconds: number;
  refreshAccessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
}

export function tokenLifetimeDefaults(options: TokenLifetimeOptions) {
  const ttl = z.int().positive();
  const tokenTtlSeconds = ttl.parse(options.tokenTtlSeconds);
  return {
    tokenTtlSeconds,
    refresh: {
      accessTtlSeconds: ttl.parse(options.refreshAccessTokenTtlSeconds ?? Math.min(900, tokenTtlSeconds)),
      refreshTtlSeconds: ttl.parse(options.refreshTokenTtlSeconds ?? 86_400),
    },
  };
}

export async function resolveCodeLifetimes(
  sessions: Pick<SessionScope, "getIssuanceLifetime">,
  observation: AuthenticatedClient,
  config: ClientSsoConfig,
  defaults: ReturnType<typeof tokenLifetimeDefaults>,
) {
  if (isClientSsoRefreshTokenEnabled(config)) {
    return resolveOnlineRefreshLifetimes(sessions, observation, {
      accessTtlSeconds: config.refreshToken?.accessTokenTtlSeconds ?? defaults.refresh.accessTtlSeconds,
      refreshTtlSeconds: config.refreshToken?.ttlSeconds ?? defaults.refresh.refreshTtlSeconds,
    });
  }
  const access = await sessions.getIssuanceLifetime(observation, defaults.tokenTtlSeconds);
  return access.remainingSeconds > 0 ? { access, refresh: undefined } : null;
}
