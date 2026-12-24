import { expect, mock, test } from "bun:test";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { UserType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { sm3 } from "sm-crypto";
import { createLoginWithOaUseCase, LoginFailedError } from "../login";

const subjectIdentifier = "00000000-0000-4000-8000-000000001001";
const clientSecret = "secret";
const validInput = {
  clientCode: "oa",
  loginId: "138550",
  timestamp: "1700000000000",
  token: "X92+9YTwAMkI9lrYcUlrlrO829Q5lNQOSq3IBzEuHjc=",
};

function fixture({
  nodeEnv = "production",
  now = 1_700_000_000_000,
  userType = UserType.Formal,
  clientExists = true,
}: {
  nodeEnv?: string;
  now?: number;
  userType?: UserType;
  clientExists?: boolean;
} = {}) {
  const events: string[] = [];
  const getActiveUserByUsername = mock(async () => ({
    id: 1001,
    subjectIdentifier,
    userType,
  }));
  const getLoginProfileById = mock(async () => ({
    mobile: "17721462865",
    name: "测试用户",
    username: validInput.loginId,
  }));
  const createPrincipalSession = mock(async () => {
    events.push("session");
    return { token: "oa-session", remainingSeconds: 240 };
  });
  const recordAuditLog = mock(async () => {
    events.push("audit");
  });
  const invalidClientError = new Error("非法client代码");
  const useCase = createLoginWithOaUseCase({
    auditLogWriter: { recordAuditLog },
    clients: { getClientByCode: async () => (clientExists ? { clientSecret } : null) },
    createInvalidClientError: () => invalidClientError,
    clock: { now: () => now },
    config: { nodeEnv },
    principalSessions: { createPrincipalSession },
    currentSessions: { resolve: async () => null, logout: async () => undefined },
    users: { getActiveUserByUsername, getLoginProfileById },
  });
  return {
    useCase,
    events,
    recordAuditLog,
    createPrincipalSession,
    getActiveUserByUsername,
    getLoginProfileById,
    invalidClientError,
  };
}

test("returns the injected protocol error for an unknown OA client", async () => {
  const { useCase, invalidClientError, getActiveUserByUsername } = fixture({ clientExists: false });

  const failure = await captureRejection(useCase.execute(validInput));

  expect(failure).toBe(invalidClientError);
  expect(getActiveUserByUsername).not.toHaveBeenCalled();
});

for (const nodeEnv of ["development", "production"]) {
  test.each(["NaN", "1700000000000junk", "0x18bcb4e0a00", "99999999999999999999999", "", "-1", " ", "1700000000000 "])(
    `rejects malformed timestamp %j in ${nodeEnv} before user lookup`,
    async (timestamp) => {
      const { useCase, getActiveUserByUsername } = fixture({ nodeEnv });
      const digest = sm3(`${validInput.loginId}|${timestamp}|${clientSecret}${clientSecret}`);
      const token = Buffer.from(digest, "hex").toBase64();

      const failure = await captureRejection(useCase.execute({ ...validInput, timestamp, token }));

      expect(failure).toBeInstanceOf(AuthzUnauthorizedError);
      expect(getActiveUserByUsername).not.toHaveBeenCalled();
    },
  );
}

test("rejects a timestamp exactly five minutes old in production before user lookup", async () => {
  const { useCase, getActiveUserByUsername } = fixture({ now: 1_700_000_300_000 });

  const failure = await captureRejection(useCase.execute(validInput));

  expect(failure).toBeInstanceOf(AuthzUnauthorizedError);
  expect(failure).toMatchObject({ message: "token过期" });
  expect(getActiveUserByUsername).not.toHaveBeenCalled();
});

test("accepts a five-minute-old signed timestamp in development and audits the new session", async () => {
  const { useCase, events, recordAuditLog, createPrincipalSession } = fixture({
    nodeEnv: "development",
    now: 1_700_000_300_000,
  });
  const longUserAgent = `oa-browser/${"x".repeat(600)}`;

  const result = await useCase.execute(validInput, {
    requestContext: {
      sourceApp: "iam",
      requestId: "req-oa",
      traceId: null,
      ip: "203.0.113.13",
      userAgent: longUserAgent,
      route: null,
      method: null,
    },
  });

  expect(result).toEqual({
    kind: "authenticated",
    token: "oa-session",
    remainingSeconds: 240,
    isMobileSet: true,
  });

  expect(events).toEqual(["session", "audit"]);
  expect(createPrincipalSession).toHaveBeenCalledWith(subjectIdentifier, {
    amr: ["oa"],
    origin: {
      ip: "203.0.113.13",
      userAgent: longUserAgent.slice(0, 512),
    },
  });
  expect(recordAuditLog).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "auth.login.oa",
      requestId: "req-oa",
      targetId: 1001,
    }),
  );
});

test("rejects an invalid OA signature before user lookup", async () => {
  const { useCase, getActiveUserByUsername } = fixture();

  const failure = await captureRejection(useCase.execute({ ...validInput, token: "invalid-signature" }));

  expect(failure).toBeInstanceOf(AuthzUnauthorizedError);
  expect(failure).toMatchObject({ message: "token校验失败" });
  expect(getActiveUserByUsername).not.toHaveBeenCalled();
});

test("rejects a non-Formal user before detail and session work", async () => {
  const { useCase, createPrincipalSession, getLoginProfileById } = fixture({ userType: UserType.External });

  const failure = await captureRejection(useCase.execute(validInput));

  expect(failure).toBeInstanceOf(LoginFailedError);
  expect(failure).toMatchObject({ message: "用户类别不支持OA登录" });
  expect(getLoginProfileById).not.toHaveBeenCalled();
  expect(createPrincipalSession).not.toHaveBeenCalled();
});
