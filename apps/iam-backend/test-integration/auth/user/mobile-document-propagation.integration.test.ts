import { expect, test } from "bun:test";
import { UserNotFoundError } from "@backend/directory/domain/user";
import { createAuditLogWriter } from "@backend/platform/db/audit";
import { auditLogs, userDocumentOutboxEntries } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedUser } from "@backend/platform/db/testing/seed";
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createAuthApiRepositories } from "@backend/surfaces/auth/composition/repositories";
import { createAuthApiUnitOfWork } from "@backend/surfaces/auth/composition/tx";
import { createSmsChallengeService } from "@backend/surfaces/auth/services/sms-challenge/sms-challenge.service";
import type { UserMobileBindingDeps } from "@backend/surfaces/auth/services/user/user.port";
import { createUserService } from "@backend/surfaces/auth/services/user/user.service";
import { createUserMobileBinding } from "@backend/surfaces/auth/services/user/user-mobile-binding.helper";
import { AuthErrorCode } from "@iam/contracts-auth";
import { UserStatus } from "@iam/contracts-core";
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
  const redis = new Redis(getRedis().url, { lazyConnect: true, maxRetriesPerRequest: 0 });
  const closeRedis = getRedis().registerClient(redis);
  const smsChallenge = createSmsChallengeService({
    redis,
    sender: { sendVerificationMessage: async () => true },
    random: { integer: () => 4217 },
    config: authTestEnv(getDatabase().databaseUrl).smsChallenge,
  });
  return { smsChallenge, redis, closeRedis };
}
