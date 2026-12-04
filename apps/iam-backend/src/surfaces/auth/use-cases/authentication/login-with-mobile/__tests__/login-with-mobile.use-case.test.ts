import { expect, mock, test } from "bun:test";
import { LoginRestrictionUnavailableError } from "@backend/identity/login-restriction/login-restriction";
import { CustomError } from "@backend/platform/runtime/errors";
import { HumanVerificationAction } from "@backend/surfaces/auth/enums/humanVerification.action";
import type { LoginWithMobileDeps } from "@backend/surfaces/auth/use-cases/authentication/login-with-mobile/login-with-mobile.use-case";
import { createLoginWithMobileUseCase } from "@backend/surfaces/auth/use-cases/authentication/login-with-mobile/login-with-mobile.use-case";
import { AuthErrorCode } from "@iam/contracts-auth";
import { captureRejection } from "@iam/test-support/assertions";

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
  const recordLoginFailure = mock<LoginWithMobileDeps["humanRisk"]["recordLoginFailure"]>(async () => {});
  const ensureActionAllowed = mock(async () => undefined);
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
  const createPrincipalSession = mock(async () => ({ token: "session-token" }));
  const recordAuditLog = mock<LoginWithMobileDeps["auditLogWriter"]["recordAuditLog"]>(async (input) => {
    auditLogs.push(input);
  });
  const deps: LoginWithMobileDeps = {
    auditLogWriter: { recordAuditLog },
    humanRisk: { recordLoginFailure },
    humanVerification: { ensureActionAllowed },
    loginRestriction: {
      clearLoginState,
      getRestriction,
      recordFailure,
    },
    principalSessions: { createPrincipalSession },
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

  return {
    auditLogs,
    clearLoginState,
    consume,
    createPrincipalSession,
    deps,
    useCase: createLoginWithMobileUseCase(deps),
    ensureActionAllowed,
    getRestriction,
    recordLoginFailure,
    recordAuditLog,
    recordFailure,
  };
}

test("invalid code delegates one atomic failure transition with the mobile trigger method", async () => {
  const fixture = createFixture();

  const failure = await captureRejection(fixture.useCase.execute({ ...credentials, code: "000000" }));
  expect(failure).toMatchObject({ message: "验证码错误" });

  expect(fixture.recordLoginFailure.mock.calls).toEqual([
    [
      HumanVerificationAction.MobileLogin,
      {
        subject: userDetail.mobile,
        ip: undefined,
        requestId: null,
        traceId: null,
      },
    ],
  ]);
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

  const failure = await captureRejection(fixture.useCase.execute({ ...credentials, code: "000000" }));
  expect(failure).toMatchObject({ message: "验证码错误" });

  expect(fixture.recordLoginFailure.mock.calls).toHaveLength(1);
  expect(fixture.recordFailure).not.toHaveBeenCalled();
  expect(fixture.consume).not.toHaveBeenCalled();
});

test("Temporary Login Restriction prevents code consumption with the canonical audit reason", async () => {
  const fixture = createFixture({ restriction: temporaryRestriction("password") });

  const failure = await captureRejection(fixture.useCase.execute(credentials));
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

  const failure = await captureRejection(fixture.useCase.execute(credentials));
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

  const failure = await captureRejection(fixture.useCase.execute(credentials));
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

  const failure = await captureRejection(fixture.useCase.execute(credentials));
  expect(failure).toBe(cause);

  expect(fixture.auditLogs).toEqual([]);
});

test("failure-state write errors are not audited as invalid codes or a real restriction", async () => {
  const fixture = createFixture();
  fixture.recordFailure.mockRejectedValue(loginRestrictionUnavailable());

  const failure = await captureRejection(fixture.useCase.execute({ ...credentials, code: "000000" }));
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

test("stops before lookup when human verification is required", async () => {
  const fixture = createFixture();
  fixture.ensureActionAllowed.mockRejectedValue(
    new CustomError("需要人机校验", {
      code: AuthErrorCode.HumanVerificationRequired,
    }),
  );

  const failure = await fixture.useCase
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
