import { expect, mock, test } from "bun:test";
import { LoginRestrictionUnavailableError } from "@backend/identity/login-restriction/login-restriction";
import { CustomError } from "@backend/platform/runtime/errors";
import { AuthErrorCode } from "@iam/contracts-auth";
import { mobileNumberCases } from "@iam/contracts-auth/testing";
import { captureRejection } from "@iam/test-support/assertions";
import { HumanVerificationAction } from "../human-verification";
import type { LoginWithMobileDeps } from "../login";
import { createLoginWithMobileUseCase } from "../login";

const subjectIdentifier = "00000000-0000-4000-8000-000000001001";

const userDetail = { id: 1001, username: "138550", name: "测试用户", mobile: "17721462865" };
const credentials = { phoneNumber: userDetail.mobile, code: "001234" };

function loginRestrictionUnavailable() {
  return new LoginRestrictionUnavailableError({
    cause: new Error("Redis unavailable"),
  });
}

function temporaryRestriction(triggerMethod: "mobile" | "password" | "unknown" = "mobile") {
  return {
    remainingSeconds: 30 * 60,
    triggerMethod,
  };
}

function createFixture(
  overrides: {
    codeValid?: boolean;
    restriction?: ReturnType<typeof temporaryRestriction> | null;
    user?: { id: number; subjectIdentifier: string; name: string } | null;
  } = {},
) {
  const auditLogs: Parameters<LoginWithMobileDeps["auditLogWriter"]["recordAuditLog"]>[0][] = [];
  const recordLoginFailure = mock(async () => {});
  const beginLoginAttempt = mock(async () => ({ recordFailure: recordLoginFailure }));
  const consume = mock<LoginWithMobileDeps["smsChallenge"]["consume"]>(async () =>
    overrides.codeValid ? "verified" : "invalid",
  );
  const getRestriction = mock(async () => overrides.restriction ?? null);
  const recordFailure = mock(async () => ({
    failureCount: 5,
    remainingAttempts: 0,
    restriction: temporaryRestriction("mobile"),
  }));
  const clearLoginState = mock(async () => undefined);
  const createPrincipalSession = mock(async () => ({ token: "session-token", remainingSeconds: 120 }));
  const recordAuditLog = mock<LoginWithMobileDeps["auditLogWriter"]["recordAuditLog"]>(async (input) => {
    auditLogs.push(input);
  });
  const deps: LoginWithMobileDeps = {
    auditLogWriter: { recordAuditLog },
    humanVerification: { beginLoginAttempt },
    loginRestriction: {
      clearLoginState,
      getRestriction,
      recordFailure,
    },
    users: {
      getActiveUserByMobile: mock(async () =>
        overrides.user === undefined ? { id: userDetail.id, name: userDetail.name, subjectIdentifier } : overrides.user,
      ),
      getLoginProfileById: mock(async () => ({
        username: userDetail.username,
        name: userDetail.name,
        mobile: userDetail.mobile,
      })),
    },
    smsChallenge: { consume },
  };

  const useCase = createLoginWithMobileUseCase(deps);
  return {
    auditLogs,
    clearLoginState,
    consume,
    createPrincipalSession,
    deps,
    execute: (input: Parameters<typeof useCase.execute>[0]) => useCase.execute(input, { createPrincipalSession }),
    beginLoginAttempt,
    getRestriction,
    recordLoginFailure,
    recordAuditLog,
    recordFailure,
  };
}

test.each(mobileNumberCases)("SMS login validates '$input' before spending a code", async ({ input, normalized }) => {
  const fixture = createFixture({ codeValid: true });
  const login = fixture.execute({ ...credentials, phoneNumber: input });
  if (normalized === null) {
    expect(await captureRejection(login)).toMatchObject({ code: AuthErrorCode.InvalidVerificationCode });
    expect(fixture.recordLoginFailure).toHaveBeenCalledTimes(1);
    expect(fixture.consume).not.toHaveBeenCalled();
    expect(fixture.createPrincipalSession).not.toHaveBeenCalled();
  } else {
    await login;
    expect(fixture.consume).toHaveBeenCalledWith(
      { purpose: "login", userId: userDetail.id, phone: normalized },
      credentials.code,
    );
    expect(fixture.createPrincipalSession).toHaveBeenCalledTimes(1);
  }
});

test("invalid code delegates one atomic failure transition with the mobile trigger method", async () => {
  const fixture = createFixture();

  const failure = await captureRejection(fixture.execute({ ...credentials, code: "000000" }));
  expect(failure).toMatchObject({ message: "验证码错误" });

  expect(fixture.beginLoginAttempt).toHaveBeenCalledWith(
    HumanVerificationAction.MobileLogin,
    userDetail.mobile,
    expect.any(Object),
    { requestContext: undefined },
  );
  expect(fixture.recordLoginFailure).toHaveBeenCalledTimes(1);
  expect(fixture.recordFailure).toHaveBeenCalledWith({
    triggerMethod: "mobile",
    userId: userDetail.id,
  });
  expect(fixture.auditLogs[0]).toMatchObject({
    details: { reason: "invalid_verification_code" },
    outcome: "failure",
  });
});

test("does not attach an invalid-code failure to an unknown user", async () => {
  const fixture = createFixture({ user: null });

  const failure = await captureRejection(fixture.execute({ ...credentials, code: "000000" }));
  expect(failure).toMatchObject({ message: "验证码错误" });

  expect(fixture.recordLoginFailure.mock.calls).toHaveLength(1);
  expect(fixture.recordFailure).not.toHaveBeenCalled();
  expect(fixture.consume).not.toHaveBeenCalled();
});

test("Temporary Login Restriction prevents code consumption with the canonical audit reason", async () => {
  const fixture = createFixture({ restriction: temporaryRestriction("password") });

  const failure = await captureRejection(fixture.execute(credentials));
  expect(failure).toMatchObject({ message: "验证码错误" });

  expect(fixture.consume).not.toHaveBeenCalled();
  expect(fixture.auditLogs[0]).toMatchObject({
    details: { reason: "too_many_login_failures" },
    outcome: "failure",
  });
});

test("fails closed when Temporary Login Restriction state cannot be confirmed", async () => {
  const fixture = createFixture();
  fixture.getRestriction.mockRejectedValue(loginRestrictionUnavailable());

  const failure = await captureRejection(fixture.execute(credentials));
  expect(failure).toMatchObject({
    code: "LOGIN_PROTECTION_UNAVAILABLE",
    httpStatus: 503,
  });

  expect(fixture.consume).not.toHaveBeenCalled();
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

  const failure = await captureRejection(fixture.execute(credentials));
  expect(failure).toMatchObject({
    code: "LOGIN_PROTECTION_UNAVAILABLE",
    httpStatus: 503,
  });

  expect(fixture.recordAuditLog).toHaveBeenCalledTimes(1);
  expect(fixture.consume).not.toHaveBeenCalled();
});

test("does not misclassify an unexpected restriction-port error as an infrastructure outage", async () => {
  const cause = new Error("unexpected adapter bug");
  const fixture = createFixture();
  fixture.getRestriction.mockRejectedValue(cause);

  const failure = await captureRejection(fixture.execute(credentials));
  expect(failure).toBe(cause);

  expect(fixture.auditLogs).toEqual([]);
});

test("failure-state write errors are not audited as invalid codes or a real restriction", async () => {
  const fixture = createFixture();
  fixture.recordFailure.mockRejectedValue(loginRestrictionUnavailable());

  const failure = await captureRejection(fixture.execute({ ...credentials, code: "000000" }));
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

test("successful code does not create a session when shared state cannot be cleared", async () => {
  const fixture = createFixture({ codeValid: true });
  fixture.clearLoginState.mockRejectedValue(loginRestrictionUnavailable());

  const failure = await captureRejection(fixture.execute(credentials));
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

test("stops before lookup when human verification is required", async () => {
  const fixture = createFixture();
  fixture.beginLoginAttempt.mockRejectedValue(
    new CustomError("需要人机校验", {
      code: AuthErrorCode.HumanVerificationRequired,
    }),
  );

  const failure = await fixture
    .execute({
      capToken: "invalid-cap-token",
      code: "000000",
      phoneNumber: userDetail.mobile,
    })
    .catch((error: unknown) => error);
  expect(failure).toHaveProperty("code", AuthErrorCode.HumanVerificationRequired);

  expect(fixture.deps.users.getActiveUserByMobile).not.toHaveBeenCalled();
  expect(fixture.consume).not.toHaveBeenCalled();
  expect(fixture.auditLogs).toHaveLength(0);
});
