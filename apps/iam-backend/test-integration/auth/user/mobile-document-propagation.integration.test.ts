import { expect, test } from "bun:test";
import { UserNotFoundError } from "@backend/directory/domain/user";
import { createAuthUserFacts } from "@backend/directory/user/auth-facts";
import { createUserDocumentInvalidation } from "@backend/documents/core/user/producer";
import { createSmsChallengeService } from "@backend/identity/authentication/sms-challenge";
import {
  createUserMobileBinding,
  createUserSelfCommands,
  type UserMobileBindingDeps,
} from "@backend/identity/credentials";
import { createAuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import { auditLogs, userDocumentOutboxEntries } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedUser } from "@backend/platform/db/testing/seed";
import { createSourceUnitOfWork } from "@backend/platform/unit-of-work";
import { AuthErrorCode } from "@iam/contracts-auth";
import { UserStatus } from "@iam/contracts-core";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import Redis from "ioredis";
import { authTestEnv, useAuthRedis } from "../support/auth-testkit";

const getDatabase = useDrizzlePostgresTestHarness();
const getRedis = useAuthRedis();

function unused(): never {
  throw new Error("Unused mobile-binding test dependency");
}

test("a failed mobile write leaves the code spent and keeps the sending cooldown", async () => {
  const pg = getDatabase();
  const user = await seedUser(pg.db, { mobile: "13800000000" });
  const consumed = Promise.withResolvers<void>();
  const continueWrite = Promise.withResolvers<void>();
  const phone = "13900000000";
  const scope = { purpose: "bind_mobile", userId: user.id, phone } as const;
  const code = "004217";
  const { smsChallenge, redis, closeRedis } = createSmsFixture();
  const userRepository = createAuthUserFacts(getDatabase().db);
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
      const paused = await userRepository.updateEnabledUserStatus(user.id, UserStatus.Pause);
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
    expect(repeat).toMatchObject({ status: "rejected", reason: { code: AuthErrorCode.InvalidVerificationCode } });
    expect(resend).toMatchObject({ status: "rejected", reason: { code: AuthErrorCode.SmsCooldown } });
    if (resend?.status !== "rejected") throw new Error("The SMS cooldown was lost");
    expect(resend.reason.retryAfterSeconds).toBeGreaterThan(0);
    expect(resend.reason.retryAfterSeconds).toBeLessThanOrEqual(60);
  } finally {
    await closeRedis();
  }
});

function makeUserService(smsChallenge: UserMobileBindingDeps["smsChallenge"], redis: UserMobileBindingDeps["redis"]) {
  const { db } = getDatabase();
  const userRepository = createAuthUserFacts(db);
  const auditLogWriter = createAuditLogWriter({ sourceApp: "auth-api", auditRepository: createAuditRepository(db) });
  const uow = createSourceUnitOfWork(db, { warn() {} });
  const mobileBinding = createUserMobileBinding({
    isMobileRegisteredByOtherUser: userRepository.isMobileRegisteredByOtherUser,
    auditLogWriter,
    smsChallenge,
    redis,
    checkValidPhoneNumber: () => true,
  });
  return createUserSelfCommands({
    auditLogWriter,
    userRepository,
    getLoginProfileByUserId: unused,
    getMobileByUsername: unused,
    consumeBindingCode: mobileBinding.consumeBindingCode,
    passwordHelper: { assertStrongPassword: unused, hashUserPassword: unused, verifyUserPassword: unused },
    revokeUserSessions: unused,
    invalidateSubjectAccess: unused,
    recordUserDocumentChange: (tx, change) =>
      createUserDocumentInvalidation({
        db: tx.db,
        lifecycle: tx,
        clock: { nowDate: () => new Date("2026-10-26T12:00:00Z") },
        jobProducer: {
          async enqueueOutboxEntries(entries) {
            return { enqueued: entries.length, jobIds: [] };
          },
        },
      }).recordChanges([change]),
    uow,
  });
}

function createSmsFixture() {
  const redis = new Redis(getRedis().url, { lazyConnect: true, maxRetriesPerRequest: 0 });
  const closeRedis = getRedis().registerClient(redis);
  const smsChallenge = createSmsChallengeService({
    redis,
    sender: { sendVerificationMessage: async () => true },
    random: { integer: () => 4217 },
    readPolicy: async () => SYSTEM_CONFIG_DEFAULTS.sms_challenge,
    config: authTestEnv(getDatabase().databaseUrl).smsChallenge,
  });
  return { smsChallenge, redis, closeRedis };
}
