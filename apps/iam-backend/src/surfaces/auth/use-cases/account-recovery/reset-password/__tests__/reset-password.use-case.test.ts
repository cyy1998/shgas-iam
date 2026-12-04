import { expect, mock, test } from "bun:test";
import type { ResetPasswordUseCaseDeps } from "@backend/surfaces/auth/use-cases/account-recovery/reset-password/reset-password.port";
import { createResetPasswordUseCase } from "@backend/surfaces/auth/use-cases/account-recovery/reset-password/reset-password.use-case";

const user = {
  id: 1,
  username: "zhangsan",
  name: "张三",
  mobile: "17721462865",
  subjectIdentifier: "20000000-0000-4000-8000-000000000001",
};
const input = { username: user.username, code: "012345", newPassword: "NewPassword123" };

function setup() {
  const revokeForPasswordReset = mock(async () => ({
    status: "completed" as const,
    batch: { userSessionsTerminated: 0, clientSessionsTerminated: 0, results: [], unfinished: [] },
  }));
  const deps = {
    auditLogWriter: { recordAuditLog: async () => {} },
    boundMobileResolver: { resolveBoundAccount: async () => user },
    recoveryRateLimit: { reserveSubmission: async () => async () => {} },
    passwordHasher: { assertStrongPassword() {}, hashUserPassword: async () => "hashed" },
    smsChallenge: { consume: async () => "verified" },
    sessionRevocation: { revokeForPasswordReset },
    logger: { warn() {}, error() {} },
    uow: {
      transaction: async () => {
        throw new Error("commit failed");
      },
    },
  } satisfies ResetPasswordUseCaseDeps;
  return { deps, revokeForPasswordReset };
}

test("keeps the user's sessions usable when the password transaction fails", async () => {
  const { deps, revokeForPasswordReset } = setup();
  const [result] = await Promise.allSettled([createResetPasswordUseCase(deps).execute(input)]);
  expect(result).toMatchObject({ status: "rejected", reason: { message: "commit failed" } });
  expect(revokeForPasswordReset).not.toHaveBeenCalled();
});
