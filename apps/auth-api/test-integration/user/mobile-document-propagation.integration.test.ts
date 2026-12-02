import { afterEach, expect, test } from "bun:test";
import { createAuthApiRepositories } from "@auth-api/composition/repositories";
import { createAuthApiUnitOfWork } from "@auth-api/composition/tx";
import { createSmsChallengeService } from "@auth-api/services/sms-challenge/sms-challenge.service";
import type { UserMobileBindingDeps } from "@auth-api/services/user/user.port";
import { createUserService } from "@auth-api/services/user/user.service";
import { createUserMobileBinding } from "@auth-api/services/user/user-mobile-binding.helper";
import { ApiErrorCode, UserStatus } from "@iam/contracts";
import { createAuditLogWriter } from "@iam/db/audit";
import { auditLogs, userDocumentOutboxEntries, users } from "@iam/db/schema";
import { useDrizzlePostgresTestHarness } from "@iam/db/testing";
import { UserNotFoundError } from "@iam/domain/user";
import { mapUnitOfWork } from "@iam/unit-of-work";
import Redis from "ioredis";
import { authTestEnv } from "../support/auth-env.fixture";
import { authRedis, resetAuthApiRedisTestDatabase } from "../support/redis.fixture";

const getDatabase = useDrizzlePostgresTestHarness();
afterEach(resetAuthApiRedisTestDatabase);

function unused(): never {
  throw new Error("Unused mobile-binding test dependency");
}

test("a failed mobile write leaves the code spent and keeps the sending cooldown", async () => {
  const pg = getDatabase();
  const [user] = await pg.db
    .insert(users)
    .values({ username: "holder", name: "Holder", mobile: "13800000000" })
    .returning();
  if (!user) throw new Error("User fixture was not inserted");
  const consumed = Promise.withResolvers<void>();
  const continueWrite = Promise.withResolvers<void>();
  const phone = "13900000000";
  const scope = { purpose: "bind_mobile", userId: user.id, phone } as const;
  const code = "004217";
  const { smsChallenge, redis, closeRedis } = createSmsFixture();
  const repositories = createAuthApiRepositories(getDatabase().db);
  const service = makeUserService(
    {
      ...smsChallenge,
      async consume(...args) {
        const result = await smsChallenge.consume(...args);
        if (result === "verified") {
          consumed.resolve();
          await continueWrite.promise;
        }
        return result;
      },
    },
    redis,
  );
  try {
    await smsChallenge.issue(scope);
    const pending = service.setMobile(user.id, phone, code);
    try {
      await Promise.race([consumed.promise, pending]);
      const paused = await repositories.user.updateEnabledUserStatus(user.id, UserStatus.Pause);
      expect(paused?.status).toBe(UserStatus.Pause);
      continueWrite.resolve();
      const [failed] = await Promise.allSettled([pending]);
      expect(failed).toEqual({ status: "rejected", reason: expect.any(UserNotFoundError) });
    } finally {
      continueWrite.resolve();
      await Promise.allSettled([pending]);
    }
    const account = await pg.db.query.users.findFirst({ where: { id: user.id } });
    const audits = await pg.db.select().from(auditLogs);
    const work = await pg.db.select().from(userDocumentOutboxEntries);
    expect(account?.mobile).toBe("13800000000");
    expect(audits).toEqual([]);
    expect(work).toEqual([]);
    const [repeat, resend] = await Promise.allSettled([
      service.setMobile(user.id, phone, code),
      smsChallenge.issue(scope),
    ]);
    expect(repeat).toMatchObject({ status: "rejected", reason: { code: ApiErrorCode.InvalidVerificationCode } });
    expect(resend).toMatchObject({ status: "rejected", reason: { code: ApiErrorCode.SmsCooldown } });
    if (resend?.status !== "rejected") throw new Error("The SMS cooldown was lost");
    expect(resend.reason.retryAfterSeconds).toBeGreaterThan(0);
    expect(resend.reason.retryAfterSeconds).toBeLessThanOrEqual(60);
  } finally {
    await closeRedis();
  }
});

function makeUserService(smsChallenge: UserMobileBindingDeps["smsChallenge"], redis: UserMobileBindingDeps["redis"]) {
  const repositories = createAuthApiRepositories(getDatabase().db);
  const auditLogWriter = createAuditLogWriter({ sourceApp: "auth-api", auditRepository: repositories.audit });
  const uow = createAuthApiUnitOfWork({
    db: getDatabase().db,
    logger: { warn() {}, error() {} },
    clock: { nowDate: () => new Date("2026-10-26T12:00:00Z") },
    userDocumentJobProducer: {
      async enqueueOutboxEntries(entries) {
        return { enqueued: entries.length, jobIds: [] };
      },
    },
  });
  return createUserService({
    userRepository: repositories.user,
    documentQuery: { getLoginProfileByUserId: unused, getMobileByUsername: unused },
    mobileBinding: createUserMobileBinding({
      userRepository: repositories.user,
      auditLogWriter,
      smsChallenge,
      redis,
      checkValidPhoneNumber: () => true,
    }),
    passwordHelper: { assertStrongPassword: unused, hashUserPassword: unused, verifyUserPassword: unused },
    sessionRevocation: { revokeUserSessions: unused },
    subjectAccessLifecycle: { run: unused },
    uow: mapUnitOfWork(uow, (tx) => ({
      userRepository: tx.repositories.user,
      auditLogWriter: tx.auditLogWriter,
      subjectAccessMutation: tx.subjectAccessMutation,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });
}

function createSmsFixture() {
  const redis = new Redis(authRedis.url, { lazyConnect: true, maxRetriesPerRequest: 0 });
  const closeRedis = authRedis.registerClient(redis);
  const smsChallenge = createSmsChallengeService({
    redis,
    sender: { sendVerificationMessage: async () => true },
    random: { integer: () => 4217 },
    config: authTestEnv(getDatabase().databaseUrl).smsChallenge,
  });
  return { smsChallenge, redis, closeRedis };
}
