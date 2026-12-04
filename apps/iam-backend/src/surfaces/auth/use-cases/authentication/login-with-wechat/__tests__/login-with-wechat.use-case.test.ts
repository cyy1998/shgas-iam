import { expect, mock, test } from "bun:test";
import { LoginFailedError } from "@backend/surfaces/auth/use-cases/authentication/login.error";
import { createLoginWithWechatUseCase } from "@backend/surfaces/auth/use-cases/authentication/login-with-wechat/login-with-wechat.use-case";
import { captureRejection } from "@iam/test-support/assertions";

const subjectIdentifier = "00000000-0000-4000-8000-000000001001";

function fixture(initialCache: string | null = null) {
  let cached = initialCache;
  const owner = { id: 1001, subjectIdentifier };
  const getActiveUserByWxId = mock<() => Promise<typeof owner | null>>(async () => owner);
  const createPrincipalSession = mock(async () => ({ token: "root-token-secret" }));
  const recordAuditLog = mock(async () => undefined);
  const getWxUserId = mock(async () => "wx-member-secret");
  const wait = mock(async () => undefined);
  const del = mock(async () => {
    cached = null;
  });
  const set = mock(async (_key: string, value: string, _mode: "EX", _seconds: number) => {
    cached = value;
  });
  const useCase = createLoginWithWechatUseCase({
    auditLogWriter: { recordAuditLog },
    cache: { del, get: async () => cached, set },
    delay: { wait },
    principalSessions: { createPrincipalSession },
    users: {
      getActiveUserByWxId,
      getLoginProfileById: async () => ({ username: "138550", name: "测试用户", mobile: null }),
    },
    wechat: { getWxUserId },
  });
  return { useCase, getActiveUserByWxId, createPrincipalSession, recordAuditLog, getWxUserId, wait, del, set };
}

test("reuses a callback code only while the same active user owns its WeCom member ID", async () => {
  const { useCase, getActiveUserByWxId, createPrincipalSession, recordAuditLog, getWxUserId } = fixture();

  const input = { code: "authorization-code-secret" };
  expect(await useCase.execute(input)).toEqual({ token: "root-token-secret", isMobileSet: false });
  expect(await useCase.execute(input)).toEqual({ token: "root-token-secret", isMobileSet: false });
  expect(getWxUserId).toHaveBeenCalledTimes(1);
  expect(recordAuditLog).toHaveBeenCalledTimes(1);
  for (const value of [input.code, "wx-member-secret", "root-token-secret"]) {
    expect(JSON.stringify(recordAuditLog.mock.calls)).not.toContain(value);
  }

  getActiveUserByWxId.mockResolvedValueOnce(null);
  const unlinked = await captureRejection(useCase.execute(input));
  expect(unlinked).toBeInstanceOf(LoginFailedError);
  getActiveUserByWxId.mockResolvedValueOnce({ id: 1002, subjectIdentifier: "00000000-0000-4000-8000-000000001002" });
  const reassigned = await captureRejection(useCase.execute(input));
  expect(reassigned).toBeInstanceOf(LoginFailedError);
  expect(createPrincipalSession).toHaveBeenCalledTimes(2);
  expect(getWxUserId).toHaveBeenCalledTimes(1);
});

test.each([
  JSON.stringify({ id: 1001, username: "legacy-user" }),
  JSON.stringify({ userId: 1001 }),
  "malformed legacy cache",
])("rejects a cache record without a verified WeCom member ID", async (cached) => {
  const { useCase, createPrincipalSession, del } = fixture(cached);

  const result = await captureRejection(useCase.execute({ code: "legacy-code" }));
  expect(result).toBeInstanceOf(LoginFailedError);
  expect(createPrincipalSession).not.toHaveBeenCalled();
  expect(del).not.toHaveBeenCalled();
});

test("polls Processing through the existing retry boundary before deleting and timing out", async () => {
  const { useCase, wait, del } = fixture("Processing");

  const failure = await captureRejection(useCase.execute({ code: "stuck-code" }));
  expect(failure).toMatchObject({ message: expect.stringContaining("微信登录超时") });

  expect(wait).toHaveBeenCalledTimes(6);
  expect(del).toHaveBeenCalledWith("wx-code:stuck-code");
});

test("preserves the Processing sentinel when the first-pass exchange fails", async () => {
  const { useCase, set, del, getWxUserId } = fixture();
  getWxUserId.mockRejectedValue(new Error("WeChat unavailable"));

  const failure = await captureRejection(useCase.execute({ code: "failed-code" }));
  expect(failure).toMatchObject({ message: expect.stringContaining("WeChat unavailable") });

  expect(set).toHaveBeenCalledTimes(1);
  expect(set).toHaveBeenCalledWith("wx-code:failed-code", "Processing", "EX", 600);
  expect(del).not.toHaveBeenCalled();
});
