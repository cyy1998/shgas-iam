import { expect, mock, test } from "bun:test";
import { LoginRestrictionUnavailableError } from "@backend/identity/login-restriction/login-restriction";
import { CustomError } from "@backend/platform/runtime/errors";
import { AuthErrorCode } from "@iam/contracts-auth";
import { captureRejection } from "@iam/test-support/assertions";
import { HumanVerificationAction } from "../human-verification";
import type { LoginWithPasswordDeps } from "../login";
import { createLoginWithPasswordUseCase } from "../login";

const subjectIdentifier = "00000000-0000-4000-8000-000000001001";

const userDetail = { id: 1001, username: "138550", name: "测试用户", mobile: "17721462865" };
const credentials = { username: userDetail.username, password: "correct-password" };
const passwordLoginUser = {
  id: userDetail.id,
  username: userDetail.username,
  name: userDetail.name,
  subjectIdentifier,
};
const passwordRecord = { password: "password-hash" };

function loginRestrictionUnavailable() {
  return new LoginRestrictionUnavailableError({
    cause: new Error("Redis unavailable"),
  });
}

function temporaryRestriction(triggerMethod: "mobile" | "password" | "unknown" = "password") {
  return {
    remainingSeconds: 30 * 60,
    triggerMethod,
  };
}

function createFixture(
  overrides: {
    passwordMatches?: boolean;
    restriction?: ReturnType<typeof temporaryRestriction> | null;
    user?: Awaited<ReturnType<LoginWithPasswordDeps["users"]["getActiveUserByUsername"]>>;
  } = {},
) {
  const auditLogs: Parameters<LoginWithPasswordDeps["auditLogWriter"]["recordAuditLog"]>[0][] = [];
  const recordLoginFailure = mock<LoginWithPasswordDeps["humanRisk"]["recordLoginFailure"]>(async () => {});
  const ensureActionAllowed = mock(async () => undefined);
  const getRestriction = mock(async () => overrides.restriction ?? null);
  const recordFailure = mock(async () => ({
    failureCount: 5,
    remainingAttempts: 0,
    restriction: temporaryRestriction("password"),
  }));
  const clearLoginState = mock(async () => undefined);
  const createPrincipalSession = mock(async () => ({ token: "session-token" }));
  const recordAuditLog = mock<LoginWithPasswordDeps["auditLogWriter"]["recordAuditLog"]>(async (input) => {
    auditLogs.push(input);
  });
  const deps: LoginWithPasswordDeps = {
    auditLogWriter: { recordAuditLog },
    humanRisk: { recordLoginFailure },
    humanVerification: { ensureActionAllowed },
    loginRestriction: {
      clearLoginState,
      getRestriction,
      recordFailure,
    },
    principalSessions: { createPrincipalSession },
    verifyUserPassword: mock(async () => overrides.passwordMatches ?? false),
    users: {
      getActiveUserByUsername: mock(async () => (overrides.user === undefined ? passwordLoginUser : overrides.user)),
      getActivePasswordHashByUserId: mock(async () => passwordRecord),
      getLoginProfileById: mock(async () => ({
        username: userDetail.username,
        name: userDetail.name,
        mobile: userDetail.mobile,
      })),
    },
  };

  return {
    auditLogs,
    clearLoginState,
    createPrincipalSession,
    deps,
    useCase: createLoginWithPasswordUseCase(deps),
    ensureActionAllowed,
    getRestriction,
    recordLoginFailure,
    recordAuditLog,
    recordFailure,
  };
}

test("invalid password delegates one atomic failure transition with the password trigger method", async () => {
  const fixture = createFixture();

  const failure = await captureRejection(fixture.useCase.execute({ ...credentials, password: "wrong-password" }));
  expect(failure).toMatchObject({ message: expect.stringContaining("最后触发方式：密码") });

  expect(fixture.recordLoginFailure.mock.calls).toEqual([
    [
      HumanVerificationAction.PasswordLogin,
      {
        subject: userDetail.username,
        ip: undefined,
        requestId: null,
        traceId: null,
      },
    ],
  ]);
  expect(fixture.recordFailure).toHaveBeenCalledWith({
    triggerMethod: "password",
    userId: userDetail.id,
  });
  expect(fixture.deps.verifyUserPassword).toHaveBeenCalledWith(passwordRecord, "wrong-password");
  expect(fixture.auditLogs).toHaveLength(1);
  expect(fixture.auditLogs[0]).toMatchObject({
    action: "auth.login.password",
    details: { reason: "invalid_password" },
    outcome: "failure",
  });
});

test("Temporary Login Restriction prevents password verification with the canonical audit reason", async () => {
  const fixture = createFixture({ restriction: temporaryRestriction("mobile") });

  const failure = await captureRejection(fixture.useCase.execute(credentials));
  expect(failure).toMatchObject({ message: expect.stringContaining("最后触发方式：手机验证码") });

  expect(fixture.deps.verifyUserPassword).not.toHaveBeenCalled();
  expect(fixture.auditLogs[0]).toMatchObject({
    details: { reason: "too_many_login_failures" },
    outcome: "failure",
  });
});

test("fails closed when Temporary Login Restriction state cannot be confirmed", async () => {
  const fixture = createFixture();
  fixture.getRestriction.mockRejectedValue(loginRestrictionUnavailable());

  const failure = await captureRejection(fixture.useCase.execute(credentials));
  expect(failure).toMatchObject({
    code: "LOGIN_PROTECTION_UNAVAILABLE",
    httpStatus: 503,
  });

  expect(fixture.deps.verifyUserPassword).not.toHaveBeenCalled();
  expect(fixture.auditLogs).toHaveLength(1);
  expect(fixture.auditLogs[0]).toMatchObject({
    details: { reason: "login_protection_unavailable" },
    outcome: "failure",
  });
});

test("keeps the fixed unavailable response when its audit write also fails", async () => {
  const fixture = createFixture();
  fixture.getRestriction.mockRejectedValue(loginRestrictionUnavailable());
  fixture.recordAuditLog.mockRejectedValue(new Error("audit database unavailable"));

  const failure = await captureRejection(fixture.useCase.execute(credentials));
  expect(failure).toMatchObject({
    code: "LOGIN_PROTECTION_UNAVAILABLE",
    httpStatus: 503,
  });

  expect(fixture.recordAuditLog).toHaveBeenCalledTimes(1);
  expect(fixture.deps.verifyUserPassword).not.toHaveBeenCalled();
});

test("does not misclassify an unexpected restriction-port error as an infrastructure outage", async () => {
  const cause = new Error("unexpected adapter bug");
  const fixture = createFixture();
  fixture.getRestriction.mockRejectedValue(cause);

  const failure = await captureRejection(fixture.useCase.execute(credentials));
  expect(failure).toBe(cause);

  expect(fixture.auditLogs).toEqual([]);
});

test("failure-state write errors are not audited as invalid credentials or a real restriction", async () => {
  const fixture = createFixture();
  fixture.recordFailure.mockRejectedValue(loginRestrictionUnavailable());

  const failure = await captureRejection(fixture.useCase.execute({ ...credentials, password: "wrong-password" }));
  expect(failure).toMatchObject({
    code: "LOGIN_PROTECTION_UNAVAILABLE",
    httpStatus: 503,
  });

  expect(fixture.auditLogs).toHaveLength(1);
  expect(fixture.auditLogs[0]).toMatchObject({
    details: { reason: "login_protection_unavailable" },
    outcome: "failure",
  });
});

test("successful credentials do not create a session when shared state cannot be cleared", async () => {
  const fixture = createFixture({ passwordMatches: true });
  fixture.clearLoginState.mockRejectedValue(loginRestrictionUnavailable());

  const failure = await captureRejection(fixture.useCase.execute(credentials));
  expect(failure).toMatchObject({
    code: "LOGIN_PROTECTION_UNAVAILABLE",
    httpStatus: 503,
  });

  expect(fixture.createPrincipalSession).not.toHaveBeenCalled();
  expect(fixture.auditLogs).toHaveLength(1);
  expect(fixture.auditLogs[0]).toMatchObject({
    details: { reason: "login_protection_unavailable" },
    outcome: "failure",
  });
});

test("records lookup risk and audit while preserving a user-not-found error", async () => {
  const fixture = createFixture({ user: null });

  const failure = await captureRejection(
    fixture.useCase.execute({
      password: "wrong-password",
      username: "missing-user",
    }),
  );
  expect(failure).toMatchObject({ message: expect.stringContaining("用户不存在") });

  expect(fixture.recordLoginFailure.mock.calls).toHaveLength(1);
  expect(fixture.auditLogs[0]).toMatchObject({
    details: { reason: "user_lookup_failed", username: "missing-user" },
    outcome: "failure",
  });
});

test("stops before lookup when human verification is required", async () => {
  const fixture = createFixture();
  fixture.ensureActionAllowed.mockRejectedValue(
    new CustomError("需要人机校验", {
      code: AuthErrorCode.HumanVerificationRequired,
    }),
  );

  const failure = await captureRejection(
    fixture.useCase.execute({
      capToken: "invalid-cap-token",
      password: "wrong-password",
      username: userDetail.username,
    }),
  );
  expect(failure).toHaveProperty("code", AuthErrorCode.HumanVerificationRequired);

  expect(fixture.deps.users.getActiveUserByUsername).not.toHaveBeenCalled();
  expect(fixture.auditLogs).toHaveLength(0);
  expect(fixture.recordLoginFailure.mock.calls).toHaveLength(0);
});
