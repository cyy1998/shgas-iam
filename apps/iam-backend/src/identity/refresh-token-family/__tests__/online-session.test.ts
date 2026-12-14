import { expect, mock, test } from "bun:test";
import type { ClientSessionObservation } from "../../session-kernel";
import { resolveOnlineRefreshLifetimes } from "../online-session";

const observation = {
  userSession: {
    userSessionId: "u-1",
    instance: "u-inst-1",
    subjectIdentifier: "sub-1",
    expiresAt: 100_000,
  },
  clientSession: {
    clientSessionId: "c-1",
    instance: "c-inst-1",
    clientId: "app",
    userSessionId: "u-1",
    subjectIdentifier: "sub-1",
    expiresAt: 50_000,
  },
  observedAt: 10_000,
  remainingSeconds: 40,
} as unknown as ClientSessionObservation;

test("resolveOnlineRefreshLifetimes clamps access TTL to refresh TTL and rejects zero remaining seconds", async () => {
  const requestedTtls: number[] = [];
  const getIssuanceLifetime = mock(async (_obs: ClientSessionObservation, ttlSeconds: number) => {
    requestedTtls.push(ttlSeconds);
    return { issuedAt: 10_000, expiresAt: 10_000 + ttlSeconds * 1000, remainingSeconds: ttlSeconds };
  });

  const resolved = await resolveOnlineRefreshLifetimes({ getIssuanceLifetime }, observation, {
    accessTtlSeconds: 900,
    refreshTtlSeconds: 60,
  });
  expect(requestedTtls).toEqual([60, 60]);
  expect(resolved?.access.remainingSeconds).toBe(60);
  expect(resolved?.refresh.remainingSeconds).toBe(60);

  const expired = await resolveOnlineRefreshLifetimes(
    {
      getIssuanceLifetime: async () => ({ issuedAt: 10_000, expiresAt: 10_000, remainingSeconds: 0 }),
    },
    observation,
    { accessTtlSeconds: 60, refreshTtlSeconds: 120 },
  );
  expect(expired).toBeNull();
});
