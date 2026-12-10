import { apiClient } from "@admin/lib/api-client";
import { readRpcErrorData } from "@admin/lib/rpc-error";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import type { AppRouter } from "@iam/contracts-directory/admin-router";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";

type SessionManagementInputs = inferRouterInputs<AppRouter>["admin"]["sessionManagement"];
type SessionManagementOutputs = inferRouterOutputs<AppRouter>["admin"]["sessionManagement"];

export type SessionListInput = SessionManagementInputs["listSessions"];
export type SessionListResult = SessionManagementOutputs["listSessions"];
export type SessionListItem = SessionListResult["result"][number];
export type LoginRestrictionListInput = SessionManagementInputs["listLoginRestrictions"];
export type LoginRestrictionListResult = SessionManagementOutputs["listLoginRestrictions"];
export type LoginRestrictionListItem = LoginRestrictionListResult["result"][number];
export type LoginRestrictionReleaseInput = SessionManagementInputs["releaseLoginRestriction"];
export type LoginRestrictionReleaseResult = SessionManagementOutputs["releaseLoginRestriction"];
export type SessionRevokeInput = SessionManagementInputs["revokeSessions"];
export type SessionRevokeResult = SessionManagementOutputs["revokeSessions"];

export const SessionManagementErrorKind = {
  CurrentSessionProtected: "current-session-protected",
  LoginStateUnavailable: "login-state-unavailable",
  RequestFailed: "request-failed",
} as const;

export type SessionManagementErrorKindValue =
  (typeof SessionManagementErrorKind)[keyof typeof SessionManagementErrorKind];

export class SessionManagementError extends Error {
  readonly kind: SessionManagementErrorKindValue;

  constructor(kind: SessionManagementErrorKindValue, message: string, cause: unknown) {
    super(message, { cause });
    this.name = SessionManagementError.name;
    this.kind = kind;
  }
}

const requestFailureMessages = {
  listSessions: "会话记录加载失败",
  listLoginRestrictions: "临时登录限制加载失败",
  releaseLoginRestriction: "临时登录限制解除失败",
  revokeSessions: "会话下线失败",
};

async function runSessionManagementRequest<T>(
  operation: keyof typeof requestFailureMessages,
  request: () => Promise<T>,
) {
  try {
    return await request();
  } catch (cause) {
    const serviceCode = readRpcErrorData(cause)?.serviceCode;
    if (serviceCode === DirectoryErrorCode.AdminLoginStateUnavailable) {
      throw new SessionManagementError(
        SessionManagementErrorKind.LoginStateUnavailable,
        "登录状态服务暂时不可用",
        cause,
      );
    }
    if (operation === "revokeSessions" && serviceCode === DirectoryErrorCode.AdminSessionCurrentProtected) {
      throw new SessionManagementError(SessionManagementErrorKind.CurrentSessionProtected, "当前管理会话受保护", cause);
    }
    throw new SessionManagementError(
      SessionManagementErrorKind.RequestFailed,
      requestFailureMessages[operation],
      cause,
    );
  }
}

export function listSessions(input: SessionListInput) {
  return runSessionManagementRequest("listSessions", () => apiClient.admin.sessionManagement.listSessions.query(input));
}

export function listLoginRestrictions(input: LoginRestrictionListInput) {
  return runSessionManagementRequest("listLoginRestrictions", () =>
    apiClient.admin.sessionManagement.listLoginRestrictions.query(input),
  );
}

export function releaseLoginRestriction(input: LoginRestrictionReleaseInput) {
  return runSessionManagementRequest("releaseLoginRestriction", () =>
    apiClient.admin.sessionManagement.releaseLoginRestriction.mutate(input),
  );
}

export function revokeSessions(input: SessionRevokeInput) {
  return runSessionManagementRequest("revokeSessions", () =>
    apiClient.admin.sessionManagement.revokeSessions.mutate(input),
  );
}
