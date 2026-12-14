import type { ClientSessionObservation, SessionKernel } from "../session-kernel";

export type OnlineRefreshIssuanceLifetime = {
  issuedAt: number;
  expiresAt: number;
  remainingSeconds: number;
};

export type OnlineRefreshSessionPort = Pick<
  ReturnType<SessionKernel<never>["forOperation"]>,
  "getIssuanceLifetime" | "getClientTtlSeconds"
>;

/**
 * Clamps effective Access Token TTL at the effective Refresh Token TTL before computing
 * session-bounded lifetimes so an issued Access Token never outlives its Refresh Token.
 */
export async function resolveOnlineRefreshLifetimes(
  sessions: Pick<OnlineRefreshSessionPort, "getIssuanceLifetime">,
  observation: ClientSessionObservation,
  ttls: { accessTtlSeconds: number; refreshTtlSeconds: number },
  clientTtlSeconds?: number,
): Promise<{ access: OnlineRefreshIssuanceLifetime; refresh: OnlineRefreshIssuanceLifetime } | null> {
  const effectiveAccessTtl = Math.min(ttls.accessTtlSeconds, ttls.refreshTtlSeconds);
  const access = await sessions.getIssuanceLifetime(observation, effectiveAccessTtl, clientTtlSeconds);
  const refresh = await sessions.getIssuanceLifetime(observation, ttls.refreshTtlSeconds, clientTtlSeconds);
  if (access.remainingSeconds <= 0 || refresh.remainingSeconds <= 0) return null;
  return { access, refresh };
}
