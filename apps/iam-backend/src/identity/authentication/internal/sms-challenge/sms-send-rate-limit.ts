import { SmsUnavailableError } from "./mobile.error";
import { SmsSendRateLimitError } from "./sms-challenge.error";
import type { SmsChallengeRedisPort } from "./sms-challenge.type";

const takeSlot = `
local count = tonumber(redis.call("GET", KEYS[1]) or 0)
if count >= tonumber(ARGV[1]) then
  local ttl = redis.call("PTTL", KEYS[1])
  if ttl < 0 then return redis.error_reply("Invalid SMS source rate state") end
  return math.max(1, ttl)
end
if redis.call("INCR", KEYS[1]) == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[2]) end
return 0
`;

export function createSmsSendRateLimit(
  redis: SmsChallengeRedisPort,
  readConfig: () => Promise<{ limit: number; windowMs: number }>,
) {
  async function checkSource(purpose: "login" | "wechat_bind", ip: string | undefined) {
    const { limit, windowMs } = await readConfig();
    const waitMs = await redis
      .eval(takeSlot, 1, `sms-send-rate:${purpose}:${ip ?? "unknown"}`, limit, windowMs)
      .catch(() => undefined);
    if (typeof waitMs !== "number" || !Number.isSafeInteger(waitMs) || waitMs < 0) throw new SmsUnavailableError();
    if (waitMs > 0) throw new SmsSendRateLimitError(Math.ceil(waitMs / 1000));
  }

  return {
    checkLoginSource: (ip: string | undefined) => checkSource("login", ip),
    checkWechatBindingSource: (ip: string | undefined) => checkSource("wechat_bind", ip),
  };
}
