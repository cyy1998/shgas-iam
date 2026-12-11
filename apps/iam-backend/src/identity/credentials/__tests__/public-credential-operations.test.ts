import { expect, mock, test } from "bun:test";
import { UserNotFoundError } from "@backend/directory/domain/user";
import { HumanVerificationRequiredError } from "@backend/identity/authentication/human-verification";
import { SmsCooldownError } from "@backend/identity/authentication/sms-challenge";
import { SystemLogEvent } from "@backend/platform/runtime/logger";
import { AuthErrorCode } from "@iam/contracts-auth";
import { CommonErrorCode } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import { createPublicCredentialOperations } from "../recovery";

const user = {
  id: 1,
  username: "zhangsan",
  name: "张三",
  mobile: "17721462865",
  subjectIdentifier: "20000000-0000-4000-8000-000000000001",
};
const resetInput = { username: user.username, code: "012345", newPassword: "NewPassword123" };

function fixture() {
  const revokeForPasswordReset = mock(async () => ({
    status: "completed" as const,
    batch: { userSessionsTerminated: 0, clientSessionsTerminated: 0, results: [], unfinished: [] },
  }));
  const deps = {
    auditLogWriter: { recordAuditLog: mock(async () => {}) },
    humanVerification: {
      verifyMaskedMobileLookup: async () => {},
      verifyPasswordReset: async () => {},
      verifySmsSend: mock(async () => {}),
    },
    users: {
      getUserByUsername: async () => user,
      getUserByMobile: async () => user,
      findUserIdentityByUsername: mock(async (username: string) =>
        username === user.username ? { id: user.id } : null,
      ),
    },
    getPublishedMobileByUsername: mock(async (_username: string): Promise<string | null> => user.mobile),
    readSmsPolicy: async () => ({ cooldownSeconds: 37 }),
    checkLoginSmsSource: async () => {},
    redis: { eval: mock(async () => 0), zrem: mock(async () => 1) },
    hashUserPassword: async () => "hashed",
    smsChallenge: {
      issue: mock(async () => ({ retryAfterSeconds: 1 })),
      consume: mock(async () => "verified" as const),
    },
    invalidateSubjectAccess: async () => undefined,
    revokeForPasswordReset,
    logger: { warn: mock(), error() {} },
    uow: {
      transaction: async () => {
        throw new Error("commit failed");
      },
    },
  } satisfies Parameters<typeof createPublicCredentialOperations>[0];
  return { deps, operations: createPublicCredentialOperations(deps) };
}

test.each([
  ["17721462865", "177****2865"],
  ["1234567", "*****67"],
  [null, null],
])("returns the masked published mobile for %s", async (mobile, expected) => {
  const { deps, operations } = fixture();
  deps.getPublishedMobileByUsername.mockResolvedValue(mobile);

  expect(await operations.maskedMobile(user.username, {})).toBe(expected);
});

test("only an absent account gets a null masked mobile when the profile is missing", async () => {
  const { deps, operations } = fixture();
  const missing = new UserNotFoundError("用户画像不存在");
  deps.getPublishedMobileByUsername.mockRejectedValue(missing);

  expect(await operations.maskedMobile("unknown", {})).toBeNull();
  expect(await captureRejection(operations.maskedMobile(user.username, {}))).toBe(missing);
});

test("preserves an unexpected published mobile lookup failure", async () => {
  const { deps, operations } = fixture();
  const failed = new Error("database unavailable");
  deps.getPublishedMobileByUsername.mockRejectedValue(failed);

  expect(await captureRejection(operations.maskedMobile(user.username, {}))).toBe(failed);
});

test.each([undefined, "", "  "])(
  "rejects an invalid login phone %s before attempting delivery",
  async (phoneNumber) => {
    const { deps, operations } = fixture();
    const failure = await captureRejection(operations.sendSms({ usage: "login", phoneNumber }));
    expect(failure).toMatchObject({
      code: phoneNumber ? DirectoryErrorCode.InvalidMobile : CommonErrorCode.BadRequest,
      httpStatus: 400,
    });
    expect(deps.smsChallenge.issue).not.toHaveBeenCalled();
  },
);

test("checks human verification before validating the SMS recipient", async () => {
  const { deps, operations } = fixture();
  deps.humanVerification.verifySmsSend.mockRejectedValue(new HumanVerificationRequiredError(undefined, "ticket"));
  const failure = await captureRejection(operations.sendSms({ usage: "password_reset" }));

  expect(failure).toMatchObject({ code: AuthErrorCode.HumanVerificationRequired, imageCaptchaTicket: "ticket" });
  expect(deps.redis.eval).not.toHaveBeenCalled();
});

test("accepts SMS cooldowns silently and warns when delivery is unconfirmed", async () => {
  const { deps, operations } = fixture();
  const input = { usage: "password_reset" as const, username: user.username };
  deps.smsChallenge.issue.mockRejectedValueOnce(new SmsCooldownError(25)).mockRejectedValueOnce(new Error("offline"));

  expect(await operations.sendSms(input)).toEqual({ retryAfterSeconds: 37 });
  expect(deps.logger.warn).not.toHaveBeenCalled();
  expect(await operations.sendSms(input)).toEqual({ retryAfterSeconds: 37 });
  expect(deps.logger.warn).toHaveBeenCalledWith(
    expect.objectContaining({ event: SystemLogEvent.PublicSmsDeliveryUnconfirmed, usage: "password_reset" }),
    "public SMS delivery unconfirmed",
  );
  expect(deps.auditLogWriter.recordAuditLog).not.toHaveBeenCalled();
});

test.each([undefined, "17721462865", "177****2865"])(
  "accepts the bound mobile %s for password reset verification",
  async (phoneNumber) => {
    const { deps, operations } = fixture();

    const error = await captureRejection(operations.resetPassword({ ...resetInput, phoneNumber }));

    expect(error).toMatchObject({ message: "commit failed" });
    expect(deps.smsChallenge.consume).toHaveBeenCalledWith(
      { purpose: "password_reset", userId: user.id, phone: user.mobile },
      resetInput.code,
    );
    expect(deps.revokeForPasswordReset).not.toHaveBeenCalled();
  },
);

test("rejects a reset for a different mobile without consuming the SMS code", async () => {
  const { deps, operations } = fixture();
  const failure = await captureRejection(operations.resetPassword({ ...resetInput, phoneNumber: "138****1234" }));

  expect(failure).toMatchObject({ code: AuthErrorCode.InvalidVerificationCode });
  expect(deps.smsChallenge.consume).not.toHaveBeenCalled();
});
