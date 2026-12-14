import { createHash, randomUUID } from "node:crypto";
import type { SmsChallengeRedisPort } from "@backend/identity/authentication/sms-challenge";
import type Redis from "ioredis";
import type { AcquireSubjectBudget, RecoveryRateLimit } from "./ports";

const takeSlot = `
local time = redis.call("TIME")
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local window = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", now - window)
if redis.call("ZCARD", KEYS[1]) >= limit then
  local oldest = redis.call("ZRANGE", KEYS[1], 0, 0, "WITHSCORES")
  return tonumber(oldest[2]) + window - now
end
redis.call("ZADD", KEYS[1], now, ARGV[3])
redis.call("PEXPIRE", KEYS[1], window)
return 0
`;

const acquireSubjectBudget = `
local count = tonumber(redis.call("GET", KEYS[1]) or "0")
if count >= tonumber(ARGV[1]) then
  return math.max(1, redis.call("TTL", KEYS[1]))
end
if redis.call("INCR", KEYS[1]) == 1 then
  redis.call("EXPIRE", KEYS[1], ARGV[2])
end
return 0
`;

export function createRedisRecoveryRateLimit(redis: SmsChallengeRedisPort & Pick<Redis, "zrem">): RecoveryRateLimit {
  return {
    async take(kind, value, windowMs, limit) {
      const key = `account-recovery:${kind}:${createHash("sha256").update(value).digest("hex")}`;
      const attempt = randomUUID();
      const retry = await redis.eval(takeSlot, 1, key, windowMs, limit, attempt);
      if (typeof retry !== "number" || retry < 0) throw new Error("Invalid recovery budget reply");
      if (retry > 0) return { retryAfterMs: retry };
      return {
        async release() {
          await redis.zrem(key, attempt);
        },
      };
    },
  };
}

export function createRedisSubjectBudget(redis: SmsChallengeRedisPort): AcquireSubjectBudget {
  return async (userId, limit, windowSeconds) => {
    const wait = await redis.eval(acquireSubjectBudget, 1, `sms-bind-send:subject:${userId}`, limit, windowSeconds);
    if (typeof wait !== "number") throw new Error("Invalid subject budget reply");
    return wait;
  };
}
