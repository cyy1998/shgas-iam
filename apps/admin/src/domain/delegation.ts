import { ClientDelegationStatus, type DelegationBusinessState } from "@iam/contracts-core/delegation";

export const delegationManualLabels = { enabled: "启用", paused: "暂停", ended: "已结束" };
export const delegationPeriodLabels = { scheduled: "未开始", current: "期间内", expired: "已到期" };

export const delegationBusinessStates: { value: DelegationBusinessState; label: string }[] = [
  { value: "scheduled", label: "未开始" },
  { value: "active", label: "生效中" },
  { value: "paused", label: "暂停" },
  { value: "expired", label: "已到期" },
  { value: "ended", label: "已结束" },
];

export function formatDelegationIdentity(name: string, code: string, deleted: boolean) {
  return `${name}（${code}）${deleted ? " · 已删除" : ""}`;
}

export function delegationStatuses(state: DelegationBusinessState): ClientDelegationStatus[] {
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
