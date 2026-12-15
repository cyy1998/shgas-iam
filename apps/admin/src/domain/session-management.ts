import { DirectoryErrorCode } from "@iam/contracts-directory";

export function toUserOption(user: { id: number; name: string; username: string }) {
  return {
    label: `${user.name}（${user.username}）`,
    value: user.id,
  };
}

export function formatSessionUser({ name, username }: { name: string | null; username: string | null }) {
  return `${name ?? "未知用户"} (${username ?? "无用户名"})`;
}

export const authMethodDisplay = {
  password: "密码",
  mobile: "手机验证码",
  oa: "OA",
  wechat: "微信",
  unknown: "未知",
} as const;

export const deviceTypeDisplay = {
  desktop: "桌面",
  mobile: "手机",
  tablet: "平板",
  unknown: "未知",
} as const;

export const operatingSystemDisplay = {
  windows: "Windows",
  macos: "macOS",
  ios: "iOS",
  android: "Android",
  linux: "Linux",
  unknown: "未知",
} as const;

export const browserDisplay = {
  chrome: "Chrome",
  edge: "Edge",
  firefox: "Firefox",
  safari: "Safari",
  wechat: "微信",
  other: "其他",
} as const;

export const userRevokeSafetyGuidance =
  "第三方应用的本地会话可能仍然有效。强制下线后，用户可以重新登录。如怀疑凭据泄露，请重置密码或暂停账号。";

export function formatRevokeSummary(sessions: {
  userSessionsTerminated: number;
  clientSessionsTerminated: number;
  excluded: number;
}) {
  const summary = `已终止 ${sessions.userSessionsTerminated} 个用户会话、${sessions.clientSessionsTerminated} 个应用会话。`;
  return sessions.excluded ? `${summary}已保留当前管理会话。` : summary;
}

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

export type SessionManagementOperation = keyof typeof requestFailureMessages;

export function classifySessionManagementError(operation: SessionManagementOperation, serviceCode: string | undefined) {
  if (serviceCode === DirectoryErrorCode.AdminLoginStateUnavailable) {
    return { kind: SessionManagementErrorKind.LoginStateUnavailable, message: "登录状态服务暂时不可用" };
  }
  if (operation === "revokeSessions" && serviceCode === DirectoryErrorCode.AdminSessionCurrentProtected) {
    return { kind: SessionManagementErrorKind.CurrentSessionProtected, message: "当前管理会话受保护" };
  }
  return { kind: SessionManagementErrorKind.RequestFailed, message: requestFailureMessages[operation] };
}
