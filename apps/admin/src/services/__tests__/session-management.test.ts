import {
  LoginRestrictionListError,
  LoginRestrictionReleaseError,
  listLoginRestrictions,
  listSessions,
  releaseLoginRestriction,
  revokeSessions,
  SessionListError,
  SessionRevokeError,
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
const auditFailure = DirectoryErrorCode.AdminLoginStateAuditFailedAfterEffect;
const unrelated = "ANOTHER_SERVICE_UNAVAILABLE";

function transportError(serviceCode: string) {
  return Object.assign(new Error("private provider details"), {
    data: { httpStatus: serviceCode === auditFailure ? 500 : 503, serviceCode },
  });
}

beforeEach(() => vi.resetAllMocks());

it.each([
  {
    load: listSessions,
    query: rpc.listSessions.query,
    ErrorType: SessionListError,
    fallback: "会话记录加载失败",
  },
  {
    load: listLoginRestrictions,
    query: rpc.listLoginRestrictions.query,
    ErrorType: LoginRestrictionListError,
    fallback: "临时登录限制加载失败",
  },
])(
  "$ErrorType.name distinguishes login-state unavailability from unrelated 503s",
  async ({ load, query, ErrorType, fallback }) => {
    const input = { conditions: {}, pageNum: 1, pageSize: 20 };
    query.mockRejectedValueOnce(transportError(unavailable)).mockRejectedValueOnce(transportError(unrelated));
    await expect(load(input)).rejects.toMatchObject({
      name: ErrorType.name,
      kind: "login-state-unavailable",
      message: "登录状态服务暂时不可用",
    });
    await expect(load(input)).rejects.toMatchObject({
      name: ErrorType.name,
      kind: "request-failed",
      message: fallback,
    });
  },
);

it.each([
  [auditFailure, "audit-failed-after-effect", "操作可能已生效，但审计记录失败"],
  [unavailable, "login-state-unavailable", "登录状态服务暂时不可用"],
  [unrelated, "request-failed", "临时登录限制解除失败"],
])("maps restriction release %s to a safe error without replay", async (code, kind, message) => {
  rpc.releaseLoginRestriction.mutate.mockRejectedValue(transportError(code));
  await expect(releaseLoginRestriction({ userId: 42 })).rejects.toMatchObject({
    name: LoginRestrictionReleaseError.name,
    kind,
    message,
  });
  expect(rpc.releaseLoginRestriction.mutate).toHaveBeenCalledExactlyOnceWith({ userId: 42 });
});

it.each([
  [auditFailure, "audit-failed-after-effect", "操作可能已生效，但审计记录失败"],
  [DirectoryErrorCode.AdminSessionCurrentProtected, "current-session-protected", "当前管理会话受保护"],
  [unavailable, "login-state-unavailable", "登录状态服务暂时不可用"],
  [unrelated, "request-failed", "会话下线失败"],
])("maps revocation %s to a safe error without replay", async (code, kind, message) => {
  const input = { target: { type: "session", principalSessionId: "ps-target" } } as const;
  rpc.revokeSessions.mutate.mockRejectedValue(transportError(code));
  await expect(revokeSessions(input)).rejects.toMatchObject({ name: SessionRevokeError.name, kind, message });
  expect(rpc.revokeSessions.mutate).toHaveBeenCalledExactlyOnceWith(input);
});
