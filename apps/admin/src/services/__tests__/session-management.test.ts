import { SessionManagementError, SessionManagementErrorKind } from "@admin/domain/session-management";
import {
  listLoginRestrictions,
  listSessions,
  releaseLoginRestriction,
  revokeSessions,
} from "@admin/services/session-management";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { beforeEach, expect, it, vi } from "vitest";

const rpc = vi.hoisted(() => ({
  listLoginRestrictions: { query: vi.fn() },
  listSessions: { query: vi.fn() },
  releaseLoginRestriction: { mutate: vi.fn() },
  revokeSessions: { mutate: vi.fn() },
}));

vi.mock("@admin/lib/api-client", () => ({ apiClient: { admin: { sessionManagement: rpc } } }));

const unavailable = DirectoryErrorCode.AdminLoginStateUnavailable;
const protectedSession = DirectoryErrorCode.AdminSessionCurrentProtected;
const unrelated = "ANOTHER_SERVICE_UNAVAILABLE";

function transportError(serviceCode: string) {
  return Object.assign(new Error("private provider details"), {
    data: { httpStatus: 503, serviceCode },
  });
}

beforeEach(() => vi.resetAllMocks());

it.each([
  {
    load: listSessions,
    query: rpc.listSessions.query,
    operation: "session list",
    fallback: "会话记录加载失败",
  },
  {
    load: listLoginRestrictions,
    query: rpc.listLoginRestrictions.query,
    operation: "login restriction list",
    fallback: "临时登录限制加载失败",
  },
])("$operation distinguishes login-state unavailability from unrelated 503s", async ({ load, query, fallback }) => {
  const input = { conditions: {}, pageNum: 1, pageSize: 20 };
  query.mockRejectedValueOnce(transportError(unavailable)).mockRejectedValueOnce(transportError(unrelated));
  await expect(load(input)).rejects.toMatchObject({
    name: SessionManagementError.name,
    kind: SessionManagementErrorKind.LoginStateUnavailable,
    message: "登录状态服务暂时不可用",
  });
  await expect(load(input)).rejects.toMatchObject({
    name: SessionManagementError.name,
    kind: SessionManagementErrorKind.RequestFailed,
    message: fallback,
  });
});

it.each([
  [unavailable, SessionManagementErrorKind.LoginStateUnavailable, "登录状态服务暂时不可用"],
  [unrelated, SessionManagementErrorKind.RequestFailed, "临时登录限制解除失败"],
  [protectedSession, SessionManagementErrorKind.RequestFailed, "临时登录限制解除失败"],
])("maps restriction release %s to a safe error without replay", async (code, kind, message) => {
  rpc.releaseLoginRestriction.mutate.mockRejectedValue(transportError(code));
  await expect(releaseLoginRestriction({ userId: 42 })).rejects.toMatchObject({
    name: SessionManagementError.name,
    kind,
    message,
  });
  expect(rpc.releaseLoginRestriction.mutate).toHaveBeenCalledExactlyOnceWith({ userId: 42 });
});

it.each([
  [protectedSession, SessionManagementErrorKind.CurrentSessionProtected, "当前管理会话受保护"],
  [unavailable, SessionManagementErrorKind.LoginStateUnavailable, "登录状态服务暂时不可用"],
  [unrelated, SessionManagementErrorKind.RequestFailed, "会话下线失败"],
])("maps revocation %s to a safe error without replay", async (code, kind, message) => {
  const target = { type: "session", principalSessionId: "00000000-0000-4000-8000-000000000043" } as const;
  rpc.revokeSessions.mutate.mockRejectedValue(transportError(code));
  const request = revokeSessions(target);
  await expect(request).rejects.toThrow(SessionManagementError);
  await expect(request).rejects.toMatchObject({ kind, message });
  expect(rpc.revokeSessions.mutate).toHaveBeenCalledExactlyOnceWith({ target });
});
