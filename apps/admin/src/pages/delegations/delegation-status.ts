import type { DelegationVo } from "@admin/services/delegation";
import { ClientDelegationStatus } from "@iam/contracts-core";

export type BusinessState = "scheduled" | "active" | "paused" | "expired" | "ended";
export const delegationBusinessStates: { value: BusinessState; label: string }[] = [
  { value: "scheduled", label: "未开始" },
  { value: "active", label: "生效中" },
  { value: "paused", label: "暂停" },
  { value: "expired", label: "已到期" },
  { value: "ended", label: "已结束" },
];
export function periodState(row: DelegationVo, now: number) {
  if (new Date(row.startTime).getTime() > now) return "scheduled";
  return new Date(row.endTime).getTime() < now ? "expired" : "active";
}
export function matchesState(row: DelegationVo, selected: BusinessState, now: number) {
  if (selected === "ended") return row.status === ClientDelegationStatus.Disable;
  if (selected === "paused") return row.status === ClientDelegationStatus.Pause;
  if (row.status === ClientDelegationStatus.Disable) return false;
  return periodState(row, now) === selected && (selected !== "active" || row.status === ClientDelegationStatus.Enable);
}
export function formatDelegationIdentity(name: string, code: string, deleted: boolean) {
  return `${name}（${code}）${deleted ? " · 已删除" : ""}`;
}
