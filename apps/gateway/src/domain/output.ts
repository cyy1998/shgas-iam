import type { ChangePlan, IgnoredChange, PlannedChange } from "./types";

export function serializePlan(plan: ChangePlan) {
  return {
    creates: serializeChanges(plan.creates),
    updates: serializeChanges(plan.updates),
    deletes: serializeChanges(plan.deletes),
    ignored: serializeOwnershipEntries(plan.ignored),
    conflicts: serializeOwnershipEntries(plan.conflicts),
  };
}

export function serializeOwnershipEntries(changes: IgnoredChange[]) {
  return changes.map(({ kind, id, reason }) => ({ kind, id, reason }));
}

function serializeChanges(changes: PlannedChange[]): Array<Pick<PlannedChange, "kind" | "id">> {
  return changes.map((change) => ({ kind: change.kind, id: change.id }));
}
