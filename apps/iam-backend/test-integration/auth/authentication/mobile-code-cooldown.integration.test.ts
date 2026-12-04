import { expect, mock, test } from "bun:test";
import { once } from "node:events";
import { mobileCodeCooldownKey } from "@backend/surfaces/auth/services/mobile/mobile-code-cooldown";
import { createSmsChallengeService } from "@backend/surfaces/auth/services/sms-challenge/sms-challenge.service";
import { AuthErrorCode } from "@iam/contracts-auth";
import { expireRedisKey, shortenRedisExpiry, useAuthRedis } from "../support/auth-testkit";

const getRedis = useAuthRedis();

const login = { purpose: "login", userId: 1, phone: "13800000000" } as const;
const passwordReset = { ...login, purpose: "password_reset" } as const;

async function fixture(cooldownSeconds = 60) {
  const {
    clients: { sender: first, observer: second },
  } = await getRedis().openScope("sms-cooldown", ["sender", "observer"]);
  const clients = [first, second] as const;
  const sender = mock(async (_phone: string, _message: string) => true);
  const createService = (redis: typeof first) =>
    createSmsChallengeService({
      redis,
      sender: { sendVerificationMessage: sender },
      config: {
        activeKeyVersion: "v1",
        peppersByVersion: new Map([["v1", Buffer.alloc(32, 1)]]),
        ttlSeconds: 300,
        maxAttempts: 5,
        cooldownSeconds,
        hourlyLimit: 5,
        dailyLimit: 10,
        maxConcurrentSends: 32,
      },
      random: { integer: () => 1234 },
    });
  return {
    clients,
    services: [createService(first), createService(second)] as const,
    sender,
  };
}

test("concurrent service instances share one send across purposes and whitespace variants", async () => {
  const f = await fixture();
  const results = await Promise.allSettled(
    Array.from({ length: 20 }, (_, i) =>
      f.services[i % 2 === 0 ? 0 : 1].issue(i % 2 ? { ...passwordReset, phone: ` ${login.phone} ` } : login),
    ),
  );
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  for (const result of results) {
    if (result.status === "rejected")
      expect(result.reason).toMatchObject({ code: AuthErrorCode.SmsCooldown, httpStatus: 429, retryAfterSeconds: 60 });
  }
  expect(f.sender).toHaveBeenCalledTimes(1);
  await f.services[0].issue({ ...login, phone: "13900000000" });
  expect(f.sender).toHaveBeenCalledTimes(2);
});

test("rejected sends preserve the code and consuming it does not release cooldown", async () => {
  const f = await fixture();
  const service = f.services[0];
  await service.issue({ ...login, phone: ` ${login.phone} ` });
  expect(f.sender).toHaveBeenCalledWith(login.phone, expect.any(String));
  const rejected = await Promise.allSettled([service.issue(login)]);
  expect(rejected[0]?.status).toBe("rejected");
  const consumed = await service.consume(login, "001234");
  expect(consumed).toBe("verified");
  const afterConsume = await Promise.allSettled([f.services[1].issue(passwordReset)]);
  expect(afterConsume[0]).toMatchObject({ status: "rejected", reason: { code: AuthErrorCode.SmsCooldown } });
  expect(f.sender).toHaveBeenCalledTimes(1);
});

test("provider failures retain a real shared cooldown", async () => {
  const f = await fixture();
  f.sender.mockRejectedValueOnce(new Error("network unavailable"));
  const failure = await Promise.allSettled([f.services[0].issue(login)]);
  expect(failure[0]).toMatchObject({
    status: "rejected",
    reason: { code: AuthErrorCode.SmsSendFailed, retryAfterSeconds: 60 },
  });
  const retry = await Promise.allSettled([f.services[1].issue(passwordReset)]);
  expect(retry[0]).toMatchObject({ status: "rejected", reason: { code: AuthErrorCode.SmsCooldown } });
  expect(f.sender).toHaveBeenCalledTimes(1);
});

test("disconnected Redis refuses sending before the provider is called", async () => {
  const f = await fixture();
  const stopped = once(f.clients[1], "end");
  f.clients[1].disconnect();
  await stopped;
  const result = await Promise.allSettled([f.services[1].issue(login)]);
  expect(result[0]).toMatchObject({
    status: "rejected",
    reason: { code: AuthErrorCode.SmsUnavailable, httpStatus: 503 },
  });
  expect(f.sender).not.toHaveBeenCalled();
});

test("a rejected retry does not slide the configured expiry", async () => {
  const f = await fixture(2);
  await f.services[0].issue(login);
  const [redis] = f.clients;
  const key = mobileCodeCooldownKey(login.phone);
  await shortenRedisExpiry(redis, key, 2_000, 800);
  const originalDeadline = await redis.pexpiretime(key);
  const result = await Promise.allSettled([f.services[1].issue(login)]);
  expect(result[0]).toMatchObject({
    status: "rejected",
    reason: { code: AuthErrorCode.SmsCooldown, retryAfterSeconds: 1 },
  });
  expect(await redis.pexpiretime(key)).toBe(originalDeadline);
  await expireRedisKey(redis, key, 800);
  const sent = await f.services[1].issue(login);
  expect(sent).toEqual({ retryAfterSeconds: 2 });
  expect(f.sender).toHaveBeenCalledTimes(2);
});
