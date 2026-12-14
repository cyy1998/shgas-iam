import { ClientDelegationStatus } from "@iam/contracts-core";

type DelegationPeriod = { startTime: string | Date; endTime: string | Date };

export type BusinessState = "scheduled" | "active" | "paused" | "expired" | "ended";
export const delegationBusinessStates: { value: BusinessState; label: string }[] = [
  { value: "scheduled", label: "未开始" },
  { value: "active", label: "生效中" },
  { value: "paused", label: "暂停" },
  { value: "expired", label: "已到期" },
  { value: "ended", label: "已结束" },
];

export function periodState(row: DelegationPeriod, now: number) {
  if (new Date(row.startTime).getTime() > now) return "scheduled";
  return new Date(row.endTime).getTime() < now ? "expired" : "active";
}

export function matchesState(
  row: DelegationPeriod & { status: ClientDelegationStatus },
  selected: BusinessState,
  now: number,
) {
  if (selected === "ended") return row.status === ClientDelegationStatus.Disable;
  if (selected === "paused") return row.status === ClientDelegationStatus.Pause;
  if (row.status === ClientDelegationStatus.Disable) return false;
  return periodState(row, now) === selected && (selected !== "active" || row.status === ClientDelegationStatus.Enable);
}

export function formatDelegationIdentity(name: string, code: string, deleted: boolean) {
  return `${name}（${code}）${deleted ? " · 已删除" : ""}`;
}

export function delegationStatuses(state: BusinessState): ClientDelegationStatus[] {
  switch (state) {
    case "ended":
      return [ClientDelegationStatus.Disable];
    case "paused":
      return [ClientDelegationStatus.Pause];
    case "active":
      return [ClientDelegationStatus.Enable];
    case "scheduled":
    case "expired":
      return [ClientDelegationStatus.Enable, ClientDelegationStatus.Pause];
  }
}

export function isDelegationWriteUnconfirmed(status: number | undefined) {
  return status === undefined || ![400, 401, 403, 404, 409, 422].includes(status);
}
