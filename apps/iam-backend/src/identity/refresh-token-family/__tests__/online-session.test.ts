import { expect, mock, test } from "bun:test";
import type { ClientSessionObservation } from "../../session-kernel";
import {
  matchesRefreshFamilySession,
  renewOnlineRefreshSession,
  resolveOnlineRefreshLifetimes,
} from "../online-session";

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

test("matchesRefreshFamilySession checks all five session binding fields", () => {
  const base = {
    userSessionId: "u-1",
    clientSessionId: "c-1",
    userSessionInstance: "u-inst-1",
    clientSessionInstance: "c-inst-1",
    clientId: "app",
  };
  expect(matchesRefreshFamilySession(base, observation)).toBe(true);
  expect(matchesRefreshFamilySession({ ...base, userSessionInstance: "u-inst-2" }, observation)).toBe(false);
  expect(matchesRefreshFamilySession({ ...base, clientSessionInstance: "c-inst-2" }, observation)).toBe(false);
  expect(matchesRefreshFamilySession({ ...base, clientId: "other" }, observation)).toBe(false);
});

test("renewOnlineRefreshSession skips renewal for grace-eligible retries and renews active presentations", async () => {
  const renewedObservation = { ...observation, remainingSeconds: 90 } as ClientSessionObservation;
  const renewClientSession = mock(async () => ({ status: "renewed" as const, value: renewedObservation }));

  const graceResult = await renewOnlineRefreshSession({ renewClientSession }, observation, "grace_eligible");
  expect(graceResult).toEqual({ kind: "ready", observation });
  expect(renewClientSession).not.toHaveBeenCalled();

  const activeResult = await renewOnlineRefreshSession({ renewClientSession }, observation, "active");
  expect(activeResult).toEqual({ kind: "ready", observation: renewedObservation });
  expect(renewClientSession).toHaveBeenCalledTimes(1);
});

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
