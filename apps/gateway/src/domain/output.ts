import type { ChangePlan, IgnoredChange, PlannedChange, TrafficConflict } from "./types";

export function serializePlan(plan: ChangePlan) {
  return {
    creates: serializeChanges(plan.creates),
    updates: serializeChanges(plan.updates),
    deletes: serializeChanges(plan.deletes),
    ignored: serializeOwnershipEntries(plan.ignored),
    conflicts: serializeOwnershipEntries(plan.conflicts),
    trafficConflicts: serializeTrafficConflicts(plan.trafficConflicts),
  };
}

export function serializeOwnershipEntries(changes: IgnoredChange[]) {
  return changes.map(({ kind, id, reason }) => ({ kind, id, reason }));
}

export function serializeTrafficConflicts(conflicts: readonly TrafficConflict[]) {
  return conflicts.map(({ kind, id, conflictingId, owner, reason }) => ({ kind, id, conflictingId, owner, reason }));
}

function serializeChanges(changes: PlannedChange[]): Array<Pick<PlannedChange, "kind" | "id">> {
  return changes.map((change) => ({ kind: change.kind, id: change.id }));
}
