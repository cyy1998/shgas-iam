import { expect, mock, test } from "bun:test";
import { createImmediateUnitOfWork } from "@backend/platform/unit-of-work/testing";
import { AuthErrorCode } from "@iam/contracts-auth";
import { captureRejection } from "@iam/test-support/assertions";
import { createRecoveryCore } from "../internal/recovery-core";
import { createSelfCommandsCore } from "../internal/self-commands-core";
import { createUserPasswordHelper } from "../password-hasher";
import { createFakePasswordHasher } from "./fakes";

const user = {
  id: 1,
  username: "mei",
  mobile: "13800000000",
  subjectIdentifier: "10000000-0000-4000-8000-000000000001",
  password: "hashed:oldPass123",
};
const input = { username: user.username, newPassword: "newPass123", code: "012345" };
const passwordHelper = createUserPasswordHelper(createFakePasswordHasher());

function fixture() {
  const events: string[] = [];
  const auditLogWriter = {
    recordAuditLog: mock(async () => {
      events.push("audit");
    }),
  };
  const smsChallenge = {
    issue: mock(async () => ({ retryAfterSeconds: 60 })),
    consume: mock(async () => "verified" as const),
  };
  const resetPasswordForBoundMobile = mock(async () => true);
  const release = mock(async () => {});
  const take = mock(async (): Promise<{ release: typeof release } | { retryAfterMs: number }> => ({ release }));
  const recovery = createRecoveryCore({
    users: {
      getUserByUsername: async () => user,
      getUserByMobile: async () => user,
      findUserIdentityByUsername: async () => user,
    },
    auditLogWriter,
    smsChallenge,
    rateLimit: { take },
    getPublishedMobileByUsername: async () => user.mobile,
    checkLoginSmsSource: async () => {},
    readSmsPolicy: async () => ({ cooldownSeconds: 60 }),
    humanVerification: {
      verifySmsSend: async () => {},
      verifyMaskedMobileLookup: async () => {},
      verifyPasswordReset: async () => {},
    },
    hashUserPassword: passwordHelper.hashUserPassword,
    invalidateSubjectAccess: async () => {
      events.push("invalidate");
    },
    revokeForPasswordReset: async () => {
      events.push("revoke");
      return {
        status: "completed",
        batch: { userSessionsTerminated: 1, clientSessionsTerminated: 0, results: [], unfinished: [] },
      };
    },
    uow: createImmediateUnitOfWork({ userRepository: { resetPasswordForBoundMobile }, auditLogWriter }),
    logger: { warn: mock(), error: mock() },
  });
  const acquireSubjectBudget = mock(async () => 0);
  const compareAndSetPassword = mock(async () => ({ id: user.id }));
  const setMobile = mock(async () => ({ id: user.id }));
  const recordUserDocumentChange = mock(async () => {});
  const commands = createSelfCommandsCore({
    auditLogWriter,
    smsChallenge,
    passwordHelper,
    acquireSubjectBudget,
    userRepository: { getUserByUsername: async () => user, isMobileRegisteredByOtherUser: async () => false },
    uow: createImmediateUnitOfWork({
      userRepository: { compareAndSetPassword, setMobile, getActivePasswordHashByUserId: async () => user },
      auditLogWriter,
      recordUserDocumentChange,
    }),
  });
  return {
    events,
    recovery,
    commands,
    smsChallenge,
    take,
    release,
    resetPasswordForBoundMobile,
    acquireSubjectBudget,
    compareAndSetPassword,
    setMobile,
    recordUserDocumentChange,
  };
}

test("recovery verifies the bound phone, commits the reset audit and invalidates access before revocation", async () => {
  const { recovery, events, smsChallenge, resetPasswordForBoundMobile, release } = fixture();
  expect(await recovery.maskedMobile(user.username, {})).toBe("138****0000");
  await recovery.sendSms({ usage: "password_reset", username: user.username });
  expect(smsChallenge.issue).toHaveBeenCalledWith({ purpose: "password_reset", userId: 1, phone: user.mobile });
  expect(await recovery.resetPassword({ ...input, phoneNumber: "138****0000" })).toEqual({
    passwordReset: true,
    sessionRevocation: "complete",
    revocationAudit: "recorded",
  });
  expect(resetPasswordForBoundMobile).toHaveBeenCalledWith(1, user.mobile, "hashed:newPass123");
  expect(release).toHaveBeenCalledTimes(1);
  expect(events).toEqual(["audit", "audit", "invalidate", "revoke", "audit"]);
});

test("failed recovery spends an attempt and throttled requests stop before delivery or reset", async () => {
  const { recovery, take, release, smsChallenge, resetPasswordForBoundMobile } = fixture();
  expect(await captureRejection(recovery.resetPassword({ ...input, phoneNumber: "13800000001" }))).toMatchObject({
    code: AuthErrorCode.InvalidVerificationCode,
  });
  expect(release).not.toHaveBeenCalled();
  take.mockResolvedValue({ retryAfterMs: 2001 });
  expect(await captureRejection(recovery.resetPassword(input))).toMatchObject({
    code: AuthErrorCode.RecoveryRateLimited,
    retryAfterSeconds: 3,
  });
  expect(await captureRejection(recovery.sendSms({ usage: "password_reset", username: user.username }))).toMatchObject({
    code: AuthErrorCode.SmsSourceLimit,
    retryAfterSeconds: 3,
  });
  expect(smsChallenge.issue).not.toHaveBeenCalled();
  expect(resetPasswordForBoundMobile).not.toHaveBeenCalled();
});

test("self service compares the password hash, limits binding SMS and publishes the changed mobile", async () => {
  const { commands, compareAndSetPassword, acquireSubjectBudget, setMobile, recordUserDocumentChange, smsChallenge } =
    fixture();
  expect(await commands.setPassword(user.username, "oldPass123", input.newPassword)).toBe(true);
  expect(compareAndSetPassword).toHaveBeenCalledWith(1, user.password, "hashed:newPass123");
  const mobile = "13800000001";
  acquireSubjectBudget.mockResolvedValueOnce(31);
  expect(await captureRejection(commands.sendBindingCode(1, mobile))).toMatchObject({ retryAfterSeconds: 31 });
  expect(smsChallenge.issue).not.toHaveBeenCalled();
  await commands.sendBindingCode(1, mobile);
  expect(smsChallenge.issue).toHaveBeenCalledWith({ purpose: "bind_mobile", userId: 1, phone: mobile });
  expect(await commands.setMobile(1, mobile, input.code)).toBe(true);
  expect(setMobile).toHaveBeenCalledWith(1, mobile);
  expect(recordUserDocumentChange).toHaveBeenCalledWith({ kind: "user", userId: 1 });
});

test("a concurrent change to the bound mobile prevents success effects", async () => {
  const { recovery, resetPasswordForBoundMobile, events } = fixture();
  resetPasswordForBoundMobile.mockResolvedValue(false);
  expect(await captureRejection(recovery.resetPassword(input))).toMatchObject({
    code: AuthErrorCode.InvalidVerificationCode,
  });
  expect(events).toEqual([]);
});

test("unavailable budgets fail closed before SMS delivery or verification", async () => {
  const { recovery, commands, take, acquireSubjectBudget, smsChallenge } = fixture();
  take.mockRejectedValue(new Error("offline"));
  acquireSubjectBudget.mockRejectedValue(new Error("offline"));
  expect(await captureRejection(recovery.resetPassword(input))).toMatchObject({
    code: AuthErrorCode.RecoveryUnavailable,
    httpStatus: 503,
  });
  expect(await captureRejection(commands.sendBindingCode(user.id, user.mobile))).toMatchObject({
    code: AuthErrorCode.SmsUnavailable,
    httpStatus: 503,
  });
  expect(smsChallenge.issue).not.toHaveBeenCalled();
  expect(smsChallenge.consume).not.toHaveBeenCalled();
});
