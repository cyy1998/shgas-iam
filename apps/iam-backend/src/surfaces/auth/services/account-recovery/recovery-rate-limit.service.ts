import { createHash, randomUUID } from "node:crypto";
import { CustomError } from "@backend/platform/runtime/errors";
import type { RedisPort } from "@backend/surfaces/auth/composition/runtime/types";
import { AuthErrorCode } from "@iam/contracts-auth";
import { SERVICE_UNAVAILABLE, TOO_MANY_REQUESTS } from "@iam/contracts-core/http";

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

function budgetUnavailable() {
  return new CustomError("账号恢复服务暂时不可用，请稍后重试", {
    code: AuthErrorCode.RecoveryUnavailable,
    httpStatus: SERVICE_UNAVAILABLE,
  });
}

class RecoveryRateLimitError extends CustomError {
  constructor(
    kind: "send" | "reset",
    public readonly retryAfterSeconds: number,
  ) {
    super(kind === "send" ? "短信请求过于频繁，请稍后重试" : "找回密码尝试过于频繁，请稍后重试", {
      code: kind === "send" ? AuthErrorCode.SmsSourceLimit : AuthErrorCode.RecoveryRateLimited,
      httpStatus: TOO_MANY_REQUESTS,
    });
  }
}

export function createRecoveryRateLimit(redis: Pick<RedisPort, "eval" | "zrem">) {
  async function take(kind: "send" | "reset", value: string, windowMs: number, limit: number) {
    const key = `account-recovery:${kind}:${createHash("sha256").update(value).digest("hex")}`;
    const attempt = randomUUID();
    const retry = await redis.eval(takeSlot, 1, key, windowMs, limit, attempt).catch(() => {
      throw budgetUnavailable();
    });
    if (typeof retry !== "number" || retry < 0) throw budgetUnavailable();
    if (retry > 0) throw new RecoveryRateLimitError(kind, Math.ceil(retry / 1000));
    return { key, attempt };
  }

  return {
    async enforceSendSource(ip?: string) {
      await take("send", ip ?? "unknown", 60_000, 20);
    },
    async reserveSubmission(username: string) {
      const { key, attempt } = await take("reset", username, 15 * 60_000, 10);
      // Each attempt releases only its own slot. If Redis is unavailable, the slot expires with the window.
      return async () => {
        await redis.zrem(key, attempt).catch(() => undefined);
      };
    },
  };
}
