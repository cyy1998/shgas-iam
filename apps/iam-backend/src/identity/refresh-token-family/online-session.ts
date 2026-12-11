import type { ClientSessionObservation, SessionKernel } from "../session-kernel";
import type { RefreshTokenFamilyRecord } from "./store";

export type OnlineRefreshIssuanceLifetime = {
  issuedAt: number;
  expiresAt: number;
  remainingSeconds: number;
};

export type OnlineRefreshSessionPort = Pick<
  ReturnType<SessionKernel<never>["forOperation"]>,
  "getIssuanceLifetime" | "renewClientSession"
>;

export type RenewOnlineRefreshSessionResult =
  | { kind: "ready"; observation: ClientSessionObservation }
  | { kind: "expired" }
  | { kind: "corrupt" };

export function matchesRefreshFamilySession(
  family: Pick<
    RefreshTokenFamilyRecord,
    "userSessionId" | "clientSessionId" | "userSessionInstance" | "clientSessionInstance" | "clientId"
  >,
  observation: ClientSessionObservation,
): boolean {
  return (
    family.userSessionId === observation.userSession.userSessionId &&
    family.clientSessionId === observation.clientSession.clientSessionId &&
    family.userSessionInstance === observation.userSession.instance &&
    family.clientSessionInstance === observation.clientSession.instance &&
    family.clientId === observation.clientSession.clientId
  );
}

/**
 * Only active refresh presentations advance the ClientSession lease.
 * Grace-eligible retries reuse the already-committed rotation without extending the lease.
 */
export async function renewOnlineRefreshSession(
  sessions: Pick<OnlineRefreshSessionPort, "renewClientSession">,
  observation: ClientSessionObservation,
  inspectedKind: "active" | "grace_eligible",
): Promise<RenewOnlineRefreshSessionResult> {
  if (inspectedKind !== "active") return { kind: "ready", observation };
  const renewed = await sessions.renewClientSession(observation);
  if (renewed.status === "corrupt") return { kind: "corrupt" };
  if (renewed.status !== "renewed") return { kind: "expired" };
  return { kind: "ready", observation: renewed.value };
}

/**
 * Clamps effective Access Token TTL at the effective Refresh Token TTL before computing
 * session-bounded lifetimes so an issued Access Token never outlives its Refresh Token.
 */
export async function resolveOnlineRefreshLifetimes(
  sessions: Pick<OnlineRefreshSessionPort, "getIssuanceLifetime">,
  observation: ClientSessionObservation,
  ttls: { accessTtlSeconds: number; refreshTtlSeconds: number },
): Promise<{ access: OnlineRefreshIssuanceLifetime; refresh: OnlineRefreshIssuanceLifetime } | null> {
  const effectiveAccessTtl = Math.min(ttls.accessTtlSeconds, ttls.refreshTtlSeconds);
  const access = await sessions.getIssuanceLifetime(observation, effectiveAccessTtl);
  const refresh = await sessions.getIssuanceLifetime(observation, ttls.refreshTtlSeconds);
  if (access.remainingSeconds <= 0 || refresh.remainingSeconds <= 0) return null;
  return { access, refresh };
}
