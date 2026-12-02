import { afterEach, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createSmsClient } from "@auth-api/lib/integrations/sms";
import { activateScript } from "@auth-api/services/sms-challenge/sms-challenge.redis";
import { createSmsChallengeService } from "@auth-api/services/sms-challenge/sms-challenge.service";
import type {
  SmsChallengeConfig,
  SmsChallengeRedisPort,
  SmsChallengeScope,
} from "@auth-api/services/sms-challenge/sms-challenge.type";
import { createTestResourceCleanupStack } from "@iam/test-support/external-test-resources";
import Redis from "ioredis";
import { authRedis, resetAuthApiRedisTestDatabase } from "../support/redis.fixture";

afterEach(resetAuthApiRedisTestDatabase);

const login = { purpose: "login", userId: 1, phone: "13800000000" } as const;
const defaultConfig: SmsChallengeConfig = {
  ttlSeconds: 300,
  maxAttempts: 5,
  cooldownSeconds: 60,
  hourlyLimit: 5,
  dailyLimit: 10,
  maxConcurrentSends: 32,
  activeKeyVersion: "v1",
  peppersByVersion: new Map([["v1", Buffer.alloc(32, 1)]]),
};
const gatewaySuccess = () => Response.json({ resultCode: "0000", resultInfo: "ok", result: "" });

async function fixture(overrides: Partial<SmsChallengeConfig> = {}) {
  const keyPrefix = `sms-challenge-test:${randomUUID()}:`;
  const connectOptions = { keyPrefix, lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null };
  const clients = [new Redis(authRedis.url, connectOptions), new Redis(authRedis.url, connectOptions)] as const;
  const resources = createTestResourceCleanupStack();
  for (const client of clients) resources.registerCleanup(authRedis.registerClient(client));
  try {
    await Promise.all(clients.map((client) => client.connect()));
  } catch (error) {
    return await resources.cleanupAfterFailure(error);
  }
  const fetchMessage = mock(async (_url: string | URL | Request, _init?: RequestInit) => gatewaySuccess());
  const sender = createSmsClient({
    clock: { now: () => 0 },
    config: { smsUrl: "https://sms.example.test", signatureKey: "fixture" },
    fetch: Object.assign(fetchMessage, { preconnect() {} }),
  });
  function createService(redis: SmsChallengeRedisPort, config: Partial<SmsChallengeConfig> = {}, integer = () => 4217) {
    return createSmsChallengeService({
      redis,
      sender,
      config: { ...defaultConfig, ...overrides, ...config },
      random: { integer },
    });
  }
  return { clients, keyPrefix, createService, fetchMessage, close: resources.close };
}

test("sends a leading-zero code bound to the account, purpose and phone, with exactly one concurrent consumption", async () => {
  const f = await fixture();
  try {
    const sender = f.createService(f.clients[0]);
    const consumer = f.createService(f.clients[1]);
    const issued = await sender.issue({ ...login, phone: ` ${login.phone} ` });
    expect(issued).toEqual({ retryAfterSeconds: 60 });
    expect(f.fetchMessage).toHaveBeenCalledTimes(1);
    const delivery = JSON.parse(String(f.fetchMessage.mock.calls[0]?.[1]?.body));
    expect(delivery).toMatchObject({ mobile: login.phone, timestamp: 0 });
    expect(delivery.message).toMatch(/短信登录.*004217.*北京时间.*请勿/u);
    for (const wrongScope of [
      { ...login, purpose: "password_reset" },
      { ...login, userId: 2 },
      { ...login, phone: "13900000000" },
    ] satisfies SmsChallengeScope[]) {
      const result = await consumer.consume(wrongScope, "004217");
      expect(result).toBe("missing_or_expired");
    }
    const results = await Promise.all(Array.from({ length: 32 }, () => consumer.consume(login, "004217")));
    expect(results.filter((result) => result === "verified")).toHaveLength(1);
    expect(results.filter((result) => result === "missing_or_expired")).toHaveLength(31);
  } finally {
    await f.close();
  }
});

test.each([
  { hourlyLimit: 1, dailyLimit: 2, code: "SMS.HOURLY_LIMIT", retryAfterSeconds: 3599 },
  { hourlyLimit: 1, dailyLimit: 1, code: "SMS.DAILY_LIMIT", retryAfterSeconds: 86399 },
])(
  "enforces $code across purposes and key rotation before touching the gateway",
  async ({ hourlyLimit, dailyLimit, code, retryAfterSeconds }) => {
    const f = await fixture({ cooldownSeconds: 1, hourlyLimit, dailyLimit });
    try {
      await f.createService(f.clients[0]).issue(login);
      await Bun.sleep(1050);
      const nextVersion = f.createService(f.clients[1], {
        activeKeyVersion: "v2",
        peppersByVersion: new Map([...defaultConfig.peppersByVersion, ["v2", Buffer.alloc(32, 2)]]),
      });
      const [denied] = await Promise.allSettled([nextVersion.issue({ ...login, purpose: "bind_mobile" })]);
      expect(denied).toMatchObject({ status: "rejected", reason: { code } });
      const remaining = denied?.status === "rejected" ? denied.reason.retryAfterSeconds : 0;
      expect(remaining).toBeLessThanOrEqual(retryAfterSeconds);
      expect(remaining).toBeGreaterThan(retryAfterSeconds - 3);
      expect(f.fetchMessage).toHaveBeenCalledTimes(1);
      expect(await nextVersion.consume(login, "004217")).toBe("verified");
    } finally {
      await f.close();
    }
  },
);

test("overload preserves the target phone's entire quota and skips the gateway", async () => {
  const f = await fixture({ maxConcurrentSends: 1, hourlyLimit: 1, dailyLimit: 1 });
  const gatewayWaiting = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  f.fetchMessage.mockImplementationOnce(() => {
    gatewayWaiting.resolve();
    return response.promise;
  });
  const service = f.createService(f.clients[0]);
  const otherPhone = { ...login, phone: "13900000000" };
  const pending = Promise.allSettled([service.issue(login)]);
  try {
    await gatewayWaiting.promise;
    const [denied] = await Promise.allSettled([service.issue(otherPhone)]);
    expect(denied).toMatchObject({ status: "rejected", reason: { code: "SMS.UNAVAILABLE" } });
    expect(f.fetchMessage).toHaveBeenCalledTimes(1);
    response.resolve(gatewaySuccess());
    expect((await pending)[0]?.status).toBe("fulfilled");
    await service.issue(otherPhone);
    expect(f.fetchMessage).toHaveBeenCalledTimes(2);
  } finally {
    response.resolve(gatewaySuccess());
    await pending;
    await f.close();
  }
});

test("invalid attempts exhaust a challenge exactly on the fifth guess", async () => {
  const f = await fixture();
  try {
    const service = f.createService(f.clients[0]);
    await service.issue(login);
    const results = await Promise.all(Array.from({ length: 5 }, () => service.consume(login, "999999")));
    expect(results.filter((result) => result === "invalid")).toHaveLength(4);
    expect(results.filter((result) => result === "exhausted")).toHaveLength(1);
    expect(await service.consume(login, "004217")).toBe("missing_or_expired");
  } finally {
    await f.close();
  }
});

test("a late gateway success cannot activate an overwritten reservation", async () => {
  const f = await fixture({ cooldownSeconds: 1 });
  const started = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Response>();
  f.fetchMessage.mockImplementationOnce(() => {
    started.resolve();
    return late.promise;
  });
  const older = f.createService(f.clients[0]);
  const newer = f.createService(f.clients[1]);
  const pending = Promise.allSettled([older.issue(login)]);
  try {
    await started.promise;
    expect(await newer.consume(login, "004217")).toBe("missing_or_expired");
    await Bun.sleep(1050);
    await newer.issue(login);
    const delivered = JSON.parse(String(f.fetchMessage.mock.calls[1]?.[1]?.body));
    const newCode = String(delivered.message).match(/验证码：([0-9]{6})。/u)?.[1];
    if (!newCode) throw new Error("Expected a new six-digit code");
    expect(newCode).not.toBe("004217");
    late.resolve(gatewaySuccess());
    const [oldSend] = await pending;
    expect(oldSend).toMatchObject({ status: "rejected", reason: { code: "SMS.CHALLENGE_EXPIRED" } });
    expect(await older.consume(login, "004217")).toBe("invalid");
    expect(await older.consume(login, newCode)).toBe("verified");
    expect(f.fetchMessage).toHaveBeenCalledTimes(2);
  } finally {
    late.resolve(gatewaySuccess());
    await pending;
    await f.close();
  }
});

test.each(["rejection", "timeout"] as const)(
  "gateway %s retains 60-second cooldown across scenarios",
  async (failure) => {
    const f = await fixture();
    try {
      if (failure === "rejection") {
        f.fetchMessage.mockResolvedValueOnce(
          Response.json({ resultCode: "8999", resultInfo: "private provider data", result: "" }),
        );
      } else {
        f.fetchMessage.mockRejectedValueOnce(new DOMException("SMS timeout", "TimeoutError"));
      }
      const first = f.createService(f.clients[0]);
      const second = f.createService(f.clients[1]);
      const [failed] = await Promise.allSettled([first.issue(login)]);
      expect(failed).toMatchObject({ status: "rejected", reason: { code: "SMS.SEND_FAILED", retryAfterSeconds: 60 } });
      const [retry] = await Promise.allSettled([second.issue({ ...login, purpose: "password_reset" })]);
      expect(retry).toMatchObject({ status: "rejected", reason: { code: "SMS.COOLDOWN", retryAfterSeconds: 60 } });
      const legacyWait = await f.clients[1].pttl(`mobile-code-cooldown:${login.phone}`);
      expect(Math.ceil(legacyWait / 1000)).toBe(60);
      expect(await second.consume(login, "004217")).toBe("missing_or_expired");
      expect(f.fetchMessage).toHaveBeenCalledTimes(1);
    } finally {
      await f.close();
    }
  },
);

test("a lost activation receipt reports an unconfirmed send without retrying gateway delivery", async () => {
  const f = await fixture();
  const redis = f.clients[0];
  try {
    const sender = f.createService({
      async eval(script, keys, ...args) {
        const result = await redis.eval(script, keys, ...args);
        if (script === activateScript) throw new Error("connection closed after write");
        return result;
      },
    });
    const [sent] = await Promise.allSettled([sender.issue(login)]);
    expect(sent).toMatchObject({
      status: "rejected",
      reason: { code: "SMS.ACTIVATION_UNCONFIRMED", retryAfterSeconds: 60 },
    });
    expect(await f.createService(f.clients[1]).consume(login, "004217")).toBe("verified");
    expect(f.fetchMessage).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

test("WeCom binds the request ID and uses the Redis deadline in the SMS and challenge TTL", async () => {
  const f = await fixture();
  const redis = f.clients[0];
  const service = f.createService(redis);
  const scope = { ...login, purpose: "wechat_bind", requestId: "request-a" } as const;
  try {
    const [seconds, microseconds] = await redis.time();
    const now = Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000);
    const deadline = now + 9_000;
    const [expired] = await Promise.allSettled([service.issue(scope, now - 1)]);
    expect(expired).toMatchObject({ status: "rejected", reason: { code: "SMS.CHALLENGE_EXPIRED" } });
    expect(f.fetchMessage).toHaveBeenCalledTimes(0);
    await service.issue(scope, deadline);
    const delivery = JSON.parse(String(f.fetchMessage.mock.calls[0]?.[1]?.body));
    const localDeadline = new Date(deadline + 8 * 60 * 60 * 1000).toISOString();
    const cutoff = `${localDeadline.slice(5, 10).replace("-", "/")} ${localDeadline.slice(11, 19)}`;
    expect(delivery.message).toContain("企业微信扫码绑定");
    expect(delivery.message).toContain(`北京时间 ${cutoff} 前使用`);

    const keys = await redis.keys(`${f.keyPrefix}sms-challenge:*`);
    expect(keys).toHaveLength(1);
    const [storedKey] = keys;
    if (!storedKey) throw new Error("Missing WeCom SMS challenge");
    const key = storedKey.slice(f.keyPrefix.length);
    expect(await redis.pexpiretime(key)).toBe(deadline);
    expect(await service.consume({ ...scope, requestId: "request-b" }, "004217")).toBe("missing_or_expired");
    expect(await service.consume(scope, "004217")).toBe("verified");
  } finally {
    await f.close();
  }
});

test("Redis stores only digests, activates the new pepper for new sends and honors older records", async () => {
  const f = await fixture();
  const redis = f.clients[0];
  const otherPhone = { ...login, purpose: "password_reset", phone: "13900000000" } as const;
  try {
    const older = f.createService(redis);
    await older.issue(login);
    const newer = f.createService(f.clients[1], {
      activeKeyVersion: "v2",
      peppersByVersion: new Map([...defaultConfig.peppersByVersion, ["v2", Buffer.alloc(32, 2)]]),
    });
    await newer.issue(otherPhone);
    const deliveries = f.fetchMessage.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(deliveries[1]?.message).toContain("找回密码");
    const keys = await redis.keys(`${f.keyPrefix}sms-challenge:*`);
    const records = await Promise.all(keys.map((key) => redis.hgetall(key.slice(f.keyPrefix.length))));
    expect(records).toHaveLength(2);
    expect(records.map((record) => record.keyVersion).sort()).toEqual(["v1", "v2"]);
    expect(records[0]?.digest).not.toBe(records[1]?.digest);
    for (const record of records) {
      expect(record.digest).toMatch(/^[a-f0-9]{64}$/u);
      expect(Object.values(record)).not.toContain("004217");
    }
    expect(await newer.consume(login, "004217")).toBe("verified");
    expect(await newer.consume(otherPhone, "004217")).toBe("verified");
  } finally {
    await f.close();
  }
});

test("a lost reservation receipt releases the unused gateway quota", async () => {
  const f = await fixture({ cooldownSeconds: 1, hourlyLimit: 1, dailyLimit: 1 });
  const redis = f.clients[0];
  try {
    let loseReceipt = true;
    const sender = f.createService({
      async eval(script, keys, ...args) {
        const result = await redis.eval(script, keys, ...args);
        if (loseReceipt) {
          loseReceipt = false;
          throw new Error("connection closed after reservation");
        }
        return result;
      },
    });
    const [sent] = await Promise.allSettled([sender.issue(login)]);
    expect(sent).toMatchObject({ status: "rejected", reason: { code: "SMS.UNAVAILABLE" } });
    expect(f.fetchMessage).toHaveBeenCalledTimes(0);
    await Bun.sleep(1050);
    const next = f.createService(f.clients[1]);
    await next.issue({ ...login, purpose: "bind_mobile" });
    expect(f.fetchMessage).toHaveBeenCalledTimes(1);
    const delivery = JSON.parse(String(f.fetchMessage.mock.calls[0]?.[1]?.body));
    expect(delivery.message).toContain("绑定或更换手机号");
  } finally {
    await f.close();
  }
});

test("two Redis failures leave a bounded phone reservation and no quota charge without gateway delivery", async () => {
  const f = await fixture({ cooldownSeconds: 1, hourlyLimit: 1, dailyLimit: 1 });
  const [redis, other] = f.clients;
  try {
    let calls = 0;
    const sender = f.createService({
      async eval(script, keyCount, ...args) {
        calls += 1;
        if (calls === 1) await redis.eval(script, keyCount, ...args);
        throw new Error("Redis connection unavailable");
      },
    });
    const [failed] = await Promise.allSettled([sender.issue(login)]);
    expect(failed).toMatchObject({ status: "rejected", reason: { code: "SMS.UNAVAILABLE" } });
    expect(calls).toBe(2);
    expect(f.fetchMessage).toHaveBeenCalledTimes(0);
    const reservationKey = `sms-challenge-reservation:${login.phone}`;
    const remaining = await other.pttl(reservationKey);
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(10_000);
    const quotaKey = `sms-challenge-quota:${login.phone}`;
    expect(await other.zcard(quotaKey)).toBe(0);

    await Bun.sleep(remaining + 25);
    expect(await other.exists(reservationKey)).toBe(0);
    await f.createService(other).issue(login);
    expect(f.fetchMessage).toHaveBeenCalledTimes(1);
    expect(await other.zcard(quotaKey)).toBe(1);
  } finally {
    await f.close();
  }
}, 15_000);

test("a gateway failure and unreadable cooldown report SMS.UNAVAILABLE without retry advice", async () => {
  const f = await fixture();
  const [redis] = f.clients;
  try {
    f.fetchMessage.mockRejectedValueOnce(new Error("gateway unavailable"));
    const service = f.createService({
      async eval(script, keyCount, ...args) {
        if (keyCount === 1 && args[0] === `mobile-code-cooldown:${login.phone}`) {
          throw new Error("cooldown state unavailable");
        }
        return await redis.eval(script, keyCount, ...args);
      },
    });
    const [failed] = await Promise.allSettled([service.issue(login)]);
    expect(failed).toMatchObject({ status: "rejected", reason: { code: "SMS.UNAVAILABLE", httpStatus: 503 } });
    if (failed?.status !== "rejected") throw new Error("Expected send failure");
    expect(failed.reason).not.toHaveProperty("retryAfterSeconds");
    expect(await redis.zcard(`sms-challenge-quota:${login.phone}`)).toBe(1);
    expect(f.fetchMessage).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});
