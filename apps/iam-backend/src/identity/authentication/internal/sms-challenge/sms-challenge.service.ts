import { createHash, createHmac, randomInt, randomUUID } from "node:crypto";
import { InvalidMobileError } from "@backend/directory/domain/user";
import { SMS_CODE_LENGTH, SMS_CODE_REGEX } from "@iam/contracts-auth";
import { SmsCooldownError, SmsSendFailedError, SmsUnavailableError } from "./mobile.error";
import { mobileCodeCooldownKey } from "./mobile-code-cooldown";
import { isValidMobileNumber } from "./mobile-number";
import { SmsActivationUnconfirmedError, SmsChallengeExpiredError, SmsQuotaError } from "./sms-challenge.error";
import {
  activateScript,
  cancelReservationScript,
  consumeScript,
  recordAttemptScript,
  reserveScript,
} from "./sms-challenge.redis";
import type {
  SmsChallengeConfig,
  SmsChallengeConsumeResult,
  SmsChallengePolicy,
  SmsChallengeRedisPort,
  SmsChallengeScope,
} from "./sms-challenge.type";

type WechatScope = Extract<SmsChallengeScope, { purpose: "wechat_bind" }>;
type StandardScope = Exclude<SmsChallengeScope, WechatScope>;

interface SmsChallengeDependencies {
  redis: SmsChallengeRedisPort;
  sender: { sendVerificationMessage(phone: string, message: string): Promise<boolean> };
  config: SmsChallengeConfig;
  readPolicy: () => Promise<SmsChallengePolicy>;
  random?: { integer(min: number, max: number): number };
}

// Covers the Redis command timeout and a retry of the idempotent attempt write.
const reservationMs = 10_000;

const operation: Record<SmsChallengeScope["purpose"], string> = {
  login: "短信登录",
  password_reset: "找回密码",
  bind_mobile: "绑定或更换手机号",
  wechat_bind: "企业微信扫码绑定",
};
const chinaTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function canonicalScope(scope: SmsChallengeScope, phone: string) {
  return JSON.stringify([scope.purpose, scope.userId, phone, scope.purpose === "wechat_bind" ? scope.requestId : null]);
}

function challengeKey(canonical: string) {
  return `sms-challenge:${createHash("sha256").update(canonical).digest("hex")}`;
}

function digest(pepper: Buffer, canonical: string, code: string) {
  return createHmac("sha256", pepper).update(`iam:sms-challenge:v1:${canonical}:${code}`).digest("hex");
}

async function redisCommand<T>(command: () => Promise<T>): Promise<T> {
  try {
    return await command();
  } catch {
    throw new SmsUnavailableError();
  }
}

export function createSmsChallengeService({
  redis,
  sender,
  config,
  readPolicy,
  random = { integer: randomInt },
}: SmsChallengeDependencies) {
  const activePepper = config.peppersByVersion.get(config.activeKeyVersion);
  if (!activePepper) throw new Error("Active SMS challenge pepper is missing");
  const pepper = activePepper;

  let inFlightSends = 0;

  function digestsForCode(canonical: string, code: string) {
    return Array.from(config.peppersByVersion, ([version, key]) => [version, digest(key, canonical, code)]).flat();
  }

  async function issue(...[scope, expiresAt]: [scope: StandardScope] | [scope: WechatScope, expiresAt: number]) {
    const phone = scope.phone.trim();
    if (!isValidMobileNumber(phone)) throw new InvalidMobileError("无效手机号");
    if (scope.purpose === "wechat_bind" && !Number.isSafeInteger(expiresAt)) throw new SmsChallengeExpiredError();
    if (inFlightSends >= config.maxConcurrentSends) throw new SmsUnavailableError();
    inFlightSends += 1;
    try {
      const policy = await readPolicy();
      const canonical = canonicalScope(scope, phone);
      const key = challengeKey(canonical);
      const cooldownKey = mobileCodeCooldownKey(phone);
      const codeSpace = 10 ** SMS_CODE_LENGTH;
      const primary = random.integer(0, codeSpace);
      const alternate = random.integer(0, codeSpace - 1);
      const primaryCode = String(primary).padStart(SMS_CODE_LENGTH, "0");
      const alternateCode = String(alternate >= primary ? alternate + 1 : alternate).padStart(SMS_CODE_LENGTH, "0");
      const sendId = randomUUID();
      const quotaKey = `sms-challenge-quota:${phone}`;
      const reservationKey = `sms-challenge-reservation:${phone}`;
      const reservationStarted = performance.now();
      const reservation = await redis
        .eval(
          reserveScript,
          4,
          key,
          cooldownKey,
          quotaKey,
          reservationKey,
          policy.ttlSeconds * 1000,
          expiresAt ?? "",
          policy.cooldownSeconds * 1000,
          sendId,
          config.activeKeyVersion,
          digest(pepper, canonical, primaryCode),
          policy.maxAttempts,
          policy.hourlyLimit,
          policy.dailyLimit,
          digest(pepper, canonical, alternateCode),
          reservationMs,
          ...digestsForCode(canonical, primaryCode),
        )
        .catch(async () => {
          // The gateway has yet to be called. Release only this send's unused reservation.
          await redis.eval(cancelReservationScript, 2, key, reservationKey, sendId).catch(() => undefined);
          throw new SmsUnavailableError();
        });
      if (!Array.isArray(reservation) || typeof reservation[1] !== "number") throw new SmsUnavailableError();
      const [state, value, useAlternate] = reservation;
      const waitSeconds = Math.ceil(value / 1000);
      if (state === "cooldown") throw new SmsCooldownError(waitSeconds);
      if (state === "hourly_limit") throw new SmsQuotaError("hour", waitSeconds);
      if (state === "daily_limit") throw new SmsQuotaError("day", waitSeconds);
      if (state === "expired") throw new SmsChallengeExpiredError();
      if (state !== "reserved" || (useAlternate !== 0 && useAlternate !== 1)) throw new SmsUnavailableError();

      const code = useAlternate === 1 ? alternateCode : primaryCode;
      const message = `您正在进行${operation[scope.purpose]}，验证码：${code}。请于北京时间 ${chinaTime.format(value)} 前使用，请勿向他人透露验证码。`;
      if (performance.now() - reservationStarted >= reservationMs) throw new SmsUnavailableError();

      // Keep a short reservation until a gateway attempt is recorded. Losing the initial
      // reservation receipt cannot charge the hour/day quota because no gateway call has started.
      const delivery = sender.sendVerificationMessage(phone, message).catch(() => false);
      const recordAttempt = () =>
        redis.eval(recordAttemptScript, 2, quotaKey, reservationKey, sendId).catch(() => undefined);
      let attemptRecorded = await recordAttempt();
      if (attemptRecorded !== 1) attemptRecorded = await recordAttempt();
      if (!(await delivery)) {
        const remaining = await redis.eval('return redis.call("PTTL", KEYS[1])', 1, cooldownKey).catch(() => undefined);
        if (typeof remaining !== "number" || remaining === -1) throw new SmsUnavailableError();
        throw new SmsSendFailedError(Math.max(0, Math.ceil(remaining / 1000)));
      }
      if (attemptRecorded !== 1) throw new SmsActivationUnconfirmedError(policy.cooldownSeconds);

      const remaining = await redis.eval(activateScript, 2, key, cooldownKey, sendId).catch(() => undefined);
      if (remaining === -1) throw new SmsChallengeExpiredError();
      if (typeof remaining !== "number") throw new SmsActivationUnconfirmedError(policy.cooldownSeconds);
      return { retryAfterSeconds: Math.ceil(remaining / 1000) };
    } finally {
      inFlightSends -= 1;
    }
  }

  async function consume(scope: SmsChallengeScope, code: string): Promise<SmsChallengeConsumeResult> {
    const canonical = canonicalScope(scope, scope.phone.trim());
    const candidate = SMS_CODE_REGEX.test(code) ? code : "";
    const candidates = digestsForCode(canonical, candidate);
    const { maxAttempts } = await readPolicy();
    const result = await redisCommand(() =>
      redis.eval(consumeScript, 1, challengeKey(canonical), maxAttempts, ...candidates),
    );
    switch (result) {
      case "verified":
      case "missing_or_expired":
      case "invalid":
      case "exhausted":
        return result;
      default:
        throw new SmsUnavailableError();
    }
  }

  return { issue, consume };
}

export type SmsChallengeService = ReturnType<typeof createSmsChallengeService>;
