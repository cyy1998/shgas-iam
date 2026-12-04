import { expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { publishUserDocument } from "@backend/documents/core/testing";
import { createSubjectAccessBootstrap } from "@backend/identity/subject-access/redis";
import { seedUser } from "@backend/platform/db/testing/seed";
import { createApiPasswordHasher } from "@backend/surfaces/auth/composition/runtime/password-hasher";
import { type Env, parseAuthApiEnv } from "@backend/surfaces/auth/env";
import { UserStatus } from "@iam/contracts-core";
import { requireDedicatedRedisTestUrl, waitForCondition } from "@iam/test-support/external-test-resources";
import type Redis from "ioredis";

export { useExclusiveRedisTestHarness as useAuthRedis } from "@iam/test-support/bun-redis";

export const ssoOrigin = "https://sso.example";

export const authTestSmsPeppersJson = '{"v1":"0eb44d336e246ca25aa53ea45c979e760b2f00925e54121801921eda8cb4a70d"}';

export function authTestEnv(databaseUrl: string, overrides: NodeJS.ProcessEnv = {}): Env {
  return parseAuthApiEnv({
    NODE_ENV: "test",
    IAM_AUTH_API_DATABASE_URL: databaseUrl,
    IAM_AUTH_API_REDIS_URL: requireDedicatedRedisTestUrl(),
    IAM_AUTH_API_SMS_URL: "https://sms.example.test/send",
    IAM_AUTH_API_SMS_SIGNATURE_KEY: "fixture",
    IAM_AUTH_API_SMS_OTP_PEPPERS_JSON: authTestSmsPeppersJson,
    IAM_AUTH_API_WECHAT_CORP_ID: "fixture",
    IAM_AUTH_API_WECHAT_CORP_SECRET: "fixture",
    IAM_AUTH_API_PASSWORD_HASH_ROUNDS: "4",
    IAM_AUTH_API_SSO_ORIGIN: ssoOrigin,
    IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID: "fixture",
    IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON: JSON.stringify({ fixture: "1".repeat(64) }),
    ...overrides,
  });
}

export async function seedAuthUser(
  db: Parameters<typeof seedUser>[0],
  redis: Redis,
  { password, ...values }: NonNullable<Parameters<typeof seedUser>[1]> & { password?: string },
) {
  const user = await seedUser(db, {
    ...values,
    subjectIdentifier: values.subjectIdentifier ?? randomUUID(),
    password: password === undefined ? undefined : await createApiPasswordHasher(4).hashPassword(password),
  });
  await publishUserDocument(db, user.id);
  await createSubjectAccessBootstrap({ redis, random: { uuid: randomUUID } }).seedMany(
    [{ subjectIdentifier: user.subjectIdentifier, state: user.status === UserStatus.Enable ? "enabled" : "disabled" }],
    new Date(),
  );
  return user;
}

export async function shortenRedisExpiry(redis: Redis, key: string, expectedMaxMs: number, expiryMs: number) {
  const remaining = await redis.pttl(key);
  expect(remaining).toBeGreaterThan(0);
  expect(remaining).toBeLessThanOrEqual(expectedMaxMs);
  expect(await redis.pexpire(key, expiryMs)).toBe(1);
}

export async function expireRedisKey(redis: Redis, key: string, expectedMaxMs: number) {
  await shortenRedisExpiry(redis, key, expectedMaxMs, 5);
  await waitForCondition(async () => (await redis.pttl(key)) === -2, { description: `Redis expiry of ${key}` });
}
