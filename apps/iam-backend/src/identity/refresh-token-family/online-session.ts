import type { ClientSsoRefreshTokenConfig } from "@iam/contracts-core";
import type { ClientSessionObservation, SessionScope } from "../session-kernel";

export type OnlineRefreshIssuanceLifetime = {
  issuedAt: number;
  expiresAt: number;
  remainingSeconds: number;
};

export type OnlineRefreshSessionPort = Pick<SessionScope, "getIssuanceLifetime" | "getClientTtlSeconds">;

type RefreshTtls = {
  accessTtlSeconds: number;
  refreshTtlSeconds: number;
  overrides?: ClientSsoRefreshTokenConfig;
};

/**
 * Clamps effective Access Token TTL at the effective Refresh Token TTL before computing
 * session-bounded lifetimes so an issued Access Token never outlives its Refresh Token.
 */
export async function resolveOnlineRefreshLifetimes(
  sessions: Pick<OnlineRefreshSessionPort, "getIssuanceLifetime">,
  observation: ClientSessionObservation,
  ttls: RefreshTtls,
  clientTtlSeconds?: number,
): Promise<{ access: OnlineRefreshIssuanceLifetime; refresh: OnlineRefreshIssuanceLifetime } | null> {
  const accessTtl = ttls.overrides?.accessTokenTtlSeconds ?? ttls.accessTtlSeconds;
  const refreshTtl = ttls.overrides?.ttlSeconds ?? ttls.refreshTtlSeconds;
  const access = await sessions.getIssuanceLifetime(observation, Math.min(accessTtl, refreshTtl), clientTtlSeconds);
  const refresh = await sessions.getIssuanceLifetime(observation, refreshTtl, clientTtlSeconds);
  if (access.remainingSeconds <= 0 || refresh.remainingSeconds <= 0) return null;
  return { access, refresh };
}

export async function resolveRotationLifetimes(
  sessions: OnlineRefreshSessionPort,
  observation: ClientSessionObservation,
  ttls: RefreshTtls,
) {
  const clientTtlSeconds = await sessions.getClientTtlSeconds();
  const lifetimes = await resolveOnlineRefreshLifetimes(sessions, observation, ttls, clientTtlSeconds);
  return lifetimes && { ...lifetimes, clientTtlSeconds };
}
