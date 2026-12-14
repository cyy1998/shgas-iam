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
  "操作开始时已索引的会话将被处理；操作期间或之后建立的新会话仍可能存在。IAM 不能保证第三方自行建立的本地会话退出。强制下线不会阻止未来重新登录；如怀疑凭据泄露，请同时执行密码重置、账号暂停或停用。";

type RevokeResult<Identity> = {
  changed: boolean;
  result: {
    sessions: {
      userSessionsTerminated: number;
      clientSessionsTerminated: number;
      excluded: number;
      failed: number;
      unknown: number;
    };
    batch?: { results: readonly { status: string }[]; unfinished: Identity[] };
    artifactCleanup?: { attempted: number; succeeded: number; failed: number };
  };
};

export function sessionRevokeTarget<Identity>(
  principalSessionId: string,
  record: { kind: "userSession" | "clientSession"; identity: Identity },
) {
  return record.kind === "clientSession"
    ? { type: "captured" as const, targets: [record.identity] }
    : { type: "session" as const, principalSessionId };
}

export function reconcileSessionRevoke<Identity>(outcome: RevokeResult<Identity>) {
  const targets = outcome.result.batch?.unfinished;
  return {
    ...formatRevokeSummary(outcome),
    retryTarget: targets?.length ? { type: "captured" as const, targets } : undefined,
  };
}

export function formatRevokeSummary({ result, changed }: RevokeResult<unknown>): {
  type: "warning" | "success" | "info";
  text: string;
} {
  const { sessions, batch, artifactCleanup: cleanup } = result;
  const finished = batch
    ? `；缺失/过期 ${batch.results.filter((item) => item.status === "missing" || item.status === "expired").length} 项，原已终止 ${batch.results.filter((item) => item.status === "already_terminated").length} 项，替换保留 ${batch.results.filter((item) => item.status === "replaced").length} 项`
    : "";
  const artifact = cleanup
    ? `；产物回收尝试 ${cleanup.attempted} 项、成功 ${cleanup.succeeded} 项、失败 ${cleanup.failed} 项`
    : "";
  const detail = `已终止 ${sessions.userSessionsTerminated} 个根会话、${sessions.clientSessionsTerminated} 个应用会话；保留 ${sessions.excluded} 个当前根${finished}${artifact}`;
  if (sessions.failed > 0 || sessions.unknown > 0) {
    return {
      type: "warning",
      text: `${detail}；失败 ${sessions.failed} 项，结果未知 ${sessions.unknown} 项，${batch ? "可主动重试原未完成集合" : "请刷新后明确发起新操作"}`,
    };
  }
  const type = cleanup && cleanup.failed > 0 ? "warning" : changed ? "success" : "info";
  return { type, text: detail };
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
