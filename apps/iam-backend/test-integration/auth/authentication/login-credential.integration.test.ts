import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { InvalidLoginCredentialError } from "@backend/surfaces/auth/services/authentication/login-credential.error";
import { createLoginCredentialParser } from "@backend/surfaces/auth/services/authentication/login-credential.parser";
import { createLoginCredential } from "@iam/contracts-auth/login-credential";
import { requireDedicatedRedisTestUrl } from "@iam/test-support/external-test-resources";
import Redis from "ioredis";
import { sm2 } from "sm-crypto";
import { useAuthRedis } from "../support/auth-testkit";

const getRedis = useAuthRedis();
const keys = sm2.generateKeyPairHex();

const KID = "2026-05-primary";
const nonceKey = (nonce: string) =>
  `login-credential-nonce:${createHash("sha256").update(`${KID}:${nonce}`).digest("hex")}`;

async function expectCredentialError(operation: () => Promise<unknown>, message: string) {
  let failure: unknown;
  try {
    await operation();
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(InvalidLoginCredentialError);
  expect((failure as Error).message).toBe(message);
}

async function createFixture(config: { maxSkewMs?: number; nonceTtlSeconds?: number } = {}) {
  const redis = new Redis(requireDedicatedRedisTestUrl());
  getRedis().registerClient(redis);
  const [seconds, microseconds] = await redis.time();
  const redisNow = Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000);
  const parser = createLoginCredentialParser({
    nonceStore: redis,
    config: {
      privateKeysByKid: { [KID]: keys.privateKey },
      maxSkewMs: config.maxSkewMs ?? 300_000,
      nonceTtlSeconds: config.nonceTtlSeconds ?? 660,
    },
  });
  const issue = (overrides: { now?: number; nonce: string; wechatQrRequestId?: string }) =>
    createLoginCredential({
      username: "zhangsan",
      password: "Password123!",
      kid: KID,
      publicKey: keys.publicKey,
      now: redisNow,
      ...overrides,
    });

  return { redis, redisNow, parser, issue };
}

describe("login credential parser Redis integration", () => {
  test("covers a future-boundary credential across its symmetric window on real Redis TIME", async () => {
    const { redis, redisNow, parser, issue } = await createFixture();
    const nonce = "integration-future-boundary-0001";
    const credential = issue({ now: redisNow + 299_500, nonce });

    expect(await parser.parseLoginPasswordCredential(credential)).toEqual({
      username: "zhangsan",
      password: "Password123!",
    });

    const pttl = await redis.pttl(nonceKey(nonce));
    expect(pttl).toBeGreaterThan(600_000);
    expect(pttl).toBeLessThanOrEqual(660_000);
    await expectCredentialError(() => parser.parseLoginPasswordCredential(credential), "登录凭证无效");
  });

  test("extends the nonce TTL beyond its floor and rejects timestamps after the configured window", async () => {
    const { redis, redisNow, parser, issue } = await createFixture({ maxSkewMs: 250, nonceTtlSeconds: 1 });
    const nonce = "integration-short-window-0001";
    const credential = issue({ now: redisNow + 150, nonce });

    await parser.parseLoginPasswordCredential(credential);
    expect(await redis.pttl(nonceKey(nonce))).toBeGreaterThan(1_000);

    await expectCredentialError(() => parser.parseLoginPasswordCredential(credential), "登录凭证无效");

    await Bun.sleep(Math.max(0, redisNow + 400 - Date.now()) + 25);
    expect(await redis.pttl(nonceKey(nonce))).toBeGreaterThan(0);
    await expectCredentialError(
      () => parser.parseLoginPasswordCredential(credential),
      "登录凭证已过期或设备时间不正确，请校正设备时间后重试",
    );
  });

  test("preserves compatibility with pre-existing legacy nonce keys", async () => {
    const { redis, parser, issue } = await createFixture();
    const nonce = "integration-legacy-nonce-0001";
    await redis.set(nonceKey(nonce), "1", "EX", 60, "NX");

    await expectCredentialError(() => parser.parseLoginPasswordCredential(issue({ nonce })), "登录凭证无效");
  });

  test("enforces WeChat binding deadline on Redis TIME and rejects replays", async () => {
    const { redisNow, parser, issue } = await createFixture();
    const requestId = "b".repeat(48);
    const active = issue({ nonce: "integration-wechat-nonce-0001", wechatQrRequestId: requestId });

    expect(
      await parser.parseWechatBindingPasswordCredential(active, { requestId, expiresAt: redisNow + 30_000 }),
    ).toEqual({ username: "zhangsan", password: "Password123!" });

    await expectCredentialError(
      () => parser.parseWechatBindingPasswordCredential(active, { requestId, expiresAt: redisNow + 30_000 }),
      "登录凭证无效",
    );
    await expectCredentialError(
      () =>
        parser.parseWechatBindingPasswordCredential(
          issue({ nonce: "integration-wechat-nonce-0002", wechatQrRequestId: requestId }),
          { requestId, expiresAt: redisNow - 1 },
        ),
      "登录凭证无效",
    );
  });

  test("fails closed when Redis is unavailable", async () => {
    const { redis, parser, issue } = await createFixture();
    redis.disconnect();

    await expectCredentialError(
      () => parser.parseLoginPasswordCredential(issue({ nonce: "integration-redis-down-0001" })),
      "登录凭证无效",
    );
  });
});
