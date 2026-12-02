import { afterEach, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createSmsChallengeService } from "@auth-api/services/sms-challenge/sms-challenge.service";
import { ApiErrorCode } from "@iam/contracts";
import { createTestResourceCleanupStack } from "@iam/test-support/external-test-resources";
import Redis from "ioredis";
import { authRedis, resetAuthApiRedisTestDatabase } from "../support/redis.fixture";

afterEach(resetAuthApiRedisTestDatabase);

const login = { purpose: "login", userId: 1, phone: "13800000000" } as const;
const passwordReset = { ...login, purpose: "password_reset" } as const;

async function fixture(cooldownSeconds = 60) {
  const keyPrefix = `sms-cooldown-test:${randomUUID()}:`;
  const clients = [0, 1].map(
    () =>
      new Redis(authRedis.url, { keyPrefix, lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null }),
  );
  const resources = createTestResourceCleanupStack();
  for (const client of clients) resources.registerCleanup(authRedis.registerClient(client));
  try {
    await Promise.all(clients.map((client) => client.connect()));
  } catch (error) {
    return await resources.cleanupAfterFailure(error);
  }
  const sender = mock(async (_phone: string, _message: string) => true);
  const services = clients.map((redis) =>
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
    }),
  );
  return {
    clients,
    services,
    sender,
    close: resources.close,
  };
}

test("concurrent service instances share one send across purposes and whitespace variants", async () => {
  const f = await fixture();
  try {
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        f.services[i % 2]!.issue(i % 2 ? { ...passwordReset, phone: ` ${login.phone} ` } : login),
      ),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    for (const result of results) {
      if (result.status === "rejected")
        expect(result.reason).toMatchObject({ code: ApiErrorCode.SmsCooldown, httpStatus: 429, retryAfterSeconds: 60 });
    }
    expect(f.sender).toHaveBeenCalledTimes(1);
    await f.services[0]!.issue({ ...login, phone: "13900000000" });
    expect(f.sender).toHaveBeenCalledTimes(2);
  } finally {
    await f.close();
  }
});

test("rejected sends preserve the code and consuming it does not release cooldown", async () => {
  const f = await fixture();
  try {
    const service = f.services[0]!;
    await service.issue({ ...login, phone: ` ${login.phone} ` });
    expect(f.sender).toHaveBeenCalledWith(login.phone, expect.any(String));
    const rejected = await Promise.allSettled([service.issue(login)]);
    expect(rejected[0]!.status).toBe("rejected");
    const consumed = await service.consume(login, "001234");
    expect(consumed).toBe("verified");
    const afterConsume = await Promise.allSettled([f.services[1]!.issue(passwordReset)]);
    expect(afterConsume[0]).toMatchObject({ status: "rejected", reason: { code: ApiErrorCode.SmsCooldown } });
    expect(f.sender).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

test("provider failures retain a real shared cooldown", async () => {
  const f = await fixture();
  try {
    f.sender.mockRejectedValueOnce(new Error("network unavailable"));
    const failure = await Promise.allSettled([f.services[0]!.issue(login)]);
    expect(failure[0]).toMatchObject({
      status: "rejected",
      reason: { code: ApiErrorCode.SmsSendFailed, retryAfterSeconds: 60 },
    });
    const retry = await Promise.allSettled([f.services[1]!.issue(passwordReset)]);
    expect(retry[0]).toMatchObject({ status: "rejected", reason: { code: ApiErrorCode.SmsCooldown } });
    expect(f.sender).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

test("disconnected Redis refuses sending before the provider is called", async () => {
  const f = await fixture();
  try {
    f.clients[1]!.disconnect();
    const result = await Promise.allSettled([f.services[1]!.issue(login)]);
    expect(result[0]).toMatchObject({
      status: "rejected",
      reason: { code: ApiErrorCode.SmsUnavailable, httpStatus: 503 },
    });
    expect(f.sender).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

test("a rejected retry does not slide the configured expiry", async () => {
  // Two real Redis seconds exercise Retry-After rounding and expiry without waiting for the production minute.
  const f = await fixture(2);
  try {
    await f.services[0]!.issue(login);
    await Bun.sleep(1100);
    const result = await Promise.allSettled([f.services[1]!.issue(login)]);
    expect(result[0]).toMatchObject({
      status: "rejected",
      reason: { code: ApiErrorCode.SmsCooldown, retryAfterSeconds: 1 },
    });
    await Bun.sleep(1100);
    const sent = await f.services[1]!.issue(login);
    expect(sent).toEqual({ retryAfterSeconds: 2 });
    expect(f.sender).toHaveBeenCalledTimes(2);
  } finally {
    await f.close();
  }
});
