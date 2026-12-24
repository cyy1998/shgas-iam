import { ClientDelegationStatus } from "../enums/client-delegation.status";

export type DelegationBusinessState = "scheduled" | "active" | "paused" | "expired" | "ended";
export type DelegationFilter = DelegationBusinessState | "open" | "all";

type Delegation = { status: ClientDelegationStatus; startTime: string | Date; endTime: string | Date };
const manualStatus = {
  [ClientDelegationStatus.Enable]: "enabled",
  [ClientDelegationStatus.Pause]: "paused",
  [ClientDelegationStatus.Disable]: "ended",
} as const;

type DelegationState = {
  manual: (typeof manualStatus)[ClientDelegationStatus];
  period: "scheduled" | "current" | "expired";
  active: boolean;
};
export type ObservedDelegation<T> = T & { state: DelegationState };

function matches({ manual, period, active }: DelegationState, filter: DelegationFilter) {
  if (filter === "all") return true;
  if (manual === "ended") return filter === "ended";
  if (filter === "open") return true;
  if (filter === "paused") return manual === "paused";
  if (filter === "active") return active;
  return filter === period;
}

export function observeDelegations<T extends Delegation>(
  records: readonly T[],
  filter: DelegationFilter,
  observedAt: number,
) {
  const rows: ObservedDelegation<T>[] = [];
  let nextChangeAt = Infinity;
  for (const record of records) {
    const start = new Date(record.startTime).getTime();
    const end = new Date(record.endTime).getTime();
    const manual = manualStatus[record.status];
    const period = observedAt < start ? "scheduled" : observedAt > end ? "expired" : "current";
    const state: DelegationState = { manual, period, active: manual === "enabled" && period === "current" };

    if (period === "scheduled") nextChangeAt = Math.min(nextChangeAt, start);
    if (period === "current") nextChangeAt = Math.min(nextChangeAt, end + 1);
    if (matches(state, filter)) rows.push({ ...record, state });
  }

  const maxTimerDelay = 2_147_483_647;
  const refreshAfterMs = nextChangeAt === Infinity ? undefined : Math.min(nextChangeAt - observedAt, maxTimerDelay);
  return { rows, refreshAfterMs };
}
