import process from "node:process";
import type { ClockPort, RedisPort } from "@backend/surfaces/auth/composition/runtime/types";
import Cap from "@cap.js/server";

type ChallengeData = {
  challenge: {
    c: number;
    s: number;
    d: number;
  };
  expires: number;
};

export interface CreateCapClientDeps {
  redis: Pick<RedisPort, "getdel" | "set" | "del">;
  clock: Pick<ClockPort, "now">;
}

const challengeKey = (token: string) => `cap:challenge:${token}`;
const tokenKey = (key: string) => `cap:token:${key}`;

function ttlSeconds(expires: number, now: number) {
  return Math.max(1, Math.ceil((expires - now) / 1000));
}

function parseChallenge(value: string | null, now: number): ChallengeData | null {
  if (value === null) {
    return null;
  }
  const data = JSON.parse(value) as ChallengeData;
  if (data.expires <= now) {
    return null;
  }
  return data;
}

export function createCapClient(deps: CreateCapClientDeps) {
  // Cap installs global signal handlers that call process.exit(). Redis TTL owns
  // expiry here, and the Auth API owns process shutdown.
  const lifecycleEvents = ["beforeExit", "SIGINT", "SIGTERM", "SIGQUIT"] as const;
  const previous = lifecycleEvents.map((event) => ({ event, listeners: new Set(process.rawListeners(event)) }));
  const cap = new Cap({
    noFSState: true,
    storage: {
      challenges: {
        async store(token, challengeData) {
          await deps.redis.set(
            challengeKey(token),
            JSON.stringify(challengeData),
            "EX",
            ttlSeconds(challengeData.expires, deps.clock.now()),
          );
        },
        async read(token) {
          const raw = await deps.redis.getdel(challengeKey(token));
          return parseChallenge(raw, deps.clock.now());
        },
        async delete(token) {
          await deps.redis.del(challengeKey(token));
        },
        async deleteExpired() {
          // Redis TTL removes expired challenges.
        },
      },
      tokens: {
        async store(key, expires) {
          await deps.redis.set(tokenKey(key), String(expires), "EX", ttlSeconds(expires, deps.clock.now()));
        },
        async get(key) {
          const raw = await deps.redis.getdel(tokenKey(key));
          if (raw === null) return null;
          const expires = Number(raw);
          return Number.isFinite(expires) && expires > deps.clock.now() ? expires : null;
        },
        async delete(key) {
          await deps.redis.del(tokenKey(key));
        },
        async deleteExpired() {
          // Redis TTL removes expired tokens.
        },
      },
    },
  });
  for (const { event, listeners } of previous) {
    for (const listener of process.rawListeners(event)) {
      if (!listeners.has(listener)) process.off(event, listener);
    }
  }
  return cap;
}

export type CapClient = ReturnType<typeof createCapClient>;
