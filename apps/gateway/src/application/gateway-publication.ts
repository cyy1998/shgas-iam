import { serializeOwnershipEntries, serializePlan, serializeTrafficConflicts } from "../domain/output";
import { sortChanges } from "../domain/planner";
import { deleteOrder, writeOrder } from "../domain/resources";
import type { ChangePlan, ManifestObject, PlannedChange } from "../domain/types";
import { GatewayError } from "./gateway.error";
import { GatewayRemoteWriteError, type GatewayRemoteWriter } from "./gateway.port";
import type { ApplyControls } from "./gateway-execution";
import { writableSnapshot } from "./gateway-snapshot";

type Target = PlannedChange & { before?: ManifestObject; after?: ManifestObject };

export async function publishGatewayPlan(
  input: ApplyControls & {
    writer: GatewayRemoteWriter;
    plan: ChangePlan;
    prune: boolean;
    signal: AbortSignal;
  },
) {
  const { writer, plan, signal } = input;
  if (plan.conflicts.length > 0) {
    throw new GatewayError(
      "GATEWAY_OWNERSHIP_CONFLICT",
      "Manifest resources conflict with existing APISIX resource ownership",
      { writeAttempted: false, conflicts: serializeOwnershipEntries(plan.conflicts) },
    );
  }

  if (plan.trafficConflicts.length > 0) {
    throw new GatewayError(
      "GATEWAY_TRAFFIC_CONFLICT",
      "Manifest routes or TLS certificates conflict with existing APISIX traffic rules",
      { writeAttempted: false, trafficConflicts: serializeTrafficConflicts(plan.trafficConflicts) },
    );
  }

  const targets: Target[] = [
    ...sortChanges([...plan.creates, ...plan.updates], writeOrder),
    ...(input.prune ? sortChanges(plan.deletes, deleteOrder) : []),
  ].map((change) => ({
    ...change,
    before: change.remote === undefined ? undefined : writableSnapshot(change, change.remote),
    after: change.desired === undefined ? undefined : writableSnapshot(change, change.desired),
  }));
  try {
    await writer.assertRestorableDeletions(input.prune ? plan.deletes : [], signal);
  } catch {
    throw new GatewayError(
      "GATEWAY_SNAPSHOT_INVALID",
      "Deletion requires a complete restorable snapshot without consumer credential children",
    );
  }
  const attempted: Target[] = [];
  try {
    for (const target of targets) {
      signal.throwIfAborted();
      attempted.push(target);
      if (target.after) await writer.upsert(target.kind, target.id, target.after, signal);
      else await writer.delete(target.kind, target.id, signal);
    }
    return {
      outcome: attempted.length ? "applied" : "no_change",
      written: attempted.length > 0,
      dryRun: false,
      prune: input.prune,
      plan: serializePlan(plan),
    };
  } catch (error) {
    if (!attempted.length)
      throw new GatewayError("GATEWAY_REMOTE_UNAVAILABLE", "Publishing did not start before its deadline");
    let unknown = signal.aborted || !(error instanceof GatewayRemoteWriteError) || error.effect === "unknown";
    let failed = false;
    const restore = sortChanges(
      attempted.filter((target) => target.before),
      writeOrder,
    );
    const remove = sortChanges(
      attempted.filter((target) => !target.before),
      deleteOrder,
    );
    for (const target of [...restore, ...remove]) {
      if (signal.aborted) {
        unknown = true;
        break;
      }
      try {
        const before = target.before;
        if (before) await writer.upsert(target.kind, target.id, before, signal);
        else await writer.delete(target.kind, target.id, signal);
      } catch (failure) {
        if (!(failure instanceof GatewayRemoteWriteError) || failure.effect === "unknown") unknown = true;
        else failed = true;
      }
    }
    const data = { writeAttempted: true, plan: serializePlan(plan) };
    if (unknown) {
      const blocked = input.block("apply_unknown");
      throw new GatewayError("GATEWAY_APPLY_UNKNOWN", "Publishing outcome is unknown and requires manual recovery", {
        ...data,
        outcome: "unknown",
        recoveryToken: blocked.recoveryToken,
      });
    }
    if (failed) {
      const blocked = input.block("rollback_failed");
      throw new GatewayError(
        "GATEWAY_ROLLBACK_FAILED",
        "Publishing and rollback failed. Manual recovery is required.",
        {
          ...data,
          outcome: "rollback_failed",
          recoveryToken: blocked.recoveryToken,
        },
      );
    }
    throw new GatewayError("GATEWAY_APPLY_ROLLED_BACK", "Publishing failed and was rolled back", {
      ...data,
      outcome: "rolled_back",
    });
  }
}
