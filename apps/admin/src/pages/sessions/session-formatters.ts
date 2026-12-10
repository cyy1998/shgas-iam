import type { SessionRevokeResult } from "@admin/services/session-management";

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

export function formatRevokeSummary({ result, changed }: SessionRevokeResult): {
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
