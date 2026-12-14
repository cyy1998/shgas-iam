import { belongsToScopeIdentity } from "./manifest";
import { normalizeForCompare, stableStringify } from "./normalize";
import { classifyRemoteOwnership } from "./ownership-policy";
import { getResourceId, resourceDefinitions, writeOrder } from "./resources";
import { resolveScopeCapabilities } from "./scope-policy";
import { findTrafficConflicts } from "./traffic-conflicts";
import type { ChangePlan, LoadedManifest, ManifestObject, PlannedChange, RemoteInventory, ResourceKind } from "./types";

export function planChanges(manifest: LoadedManifest, remote: RemoteInventory): ChangePlan {
  const plan: ChangePlan = {
    creates: [],
    updates: [],
    deletes: [],
    ignored: [],
    conflicts: [],
    invalidScopeItems: [],
    trafficConflicts: [],
  };

  for (const definition of resourceDefinitions) {
    const desired = new Map<string, ManifestObject>();

    for (const resource of manifest.resources[definition.kind]) {
      const id = getResourceId(definition, resource);
      if (id) {
        desired.set(id, resource);
      }
    }

    const canOwnByLabel =
      definition.kind !== "plugin_metadata" || resolveScopeCapabilities(manifest.scope).canManagePluginMetadata;
    for (const item of remote.invalidItems) {
      const { kind, id, labels } = item;
      if (kind !== definition.kind) continue;
      if (
        desired.has(id) ||
        belongsToScopeIdentity(kind, id, manifest.scope) ||
        (canOwnByLabel && labels?.env === manifest.scope.env && labels.app === manifest.scope.app)
      ) {
        plan.invalidScopeItems.push(item);
      } else {
        plan.ignored.push({ kind, id, reason: "unreadable" });
      }
    }

    const remoteById = new Map<string, ManifestObject>();
    for (const resource of remote.resources[definition.kind]) {
      const id = getResourceId(definition, resource);
      if (id) {
        remoteById.set(id, resource);
      }
    }

    for (const [id, desiredResource] of desired.entries()) {
      const remoteResource = remoteById.get(id);
      if (!remoteResource) {
        plan.creates.push({ kind: definition.kind, id, desired: desiredResource });
        continue;
      }

      const ownership = classifyRemoteOwnership(definition.kind, remoteResource, manifest.scope);
      if (ownership !== "owned") {
        plan.conflicts.push({ kind: definition.kind, id, reason: ownership });
        continue;
      }

      const desiredNormalized = stableStringify(normalizeForCompare(definition.kind, desiredResource));
      const remoteNormalized = stableStringify(normalizeForCompare(definition.kind, remoteResource));
      if (desiredNormalized !== remoteNormalized) {
        plan.updates.push({ kind: definition.kind, id, desired: desiredResource, remote: remoteResource });
      }
    }

    for (const [id, remoteResource] of remoteById.entries()) {
      if (desired.has(id)) {
        continue;
      }

      const ownership = classifyRemoteOwnership(definition.kind, remoteResource, manifest.scope);
      if (ownership === "owned") {
        plan.deletes.push({ kind: definition.kind, id, remote: remoteResource });
      } else {
        plan.ignored.push({ kind: definition.kind, id, remote: remoteResource, reason: ownership });
      }
    }
  }

  plan.ignored = sortChanges(plan.ignored, writeOrder);
  plan.trafficConflicts = findTrafficConflicts(manifest, plan.ignored);
  return plan;
}

export function sortChanges<T extends PlannedChange>(changes: T[], order: ResourceKind[]): T[] {
  return [...changes].sort((left, right) => {
    const leftIndex = order.indexOf(left.kind);
    const rightIndex = order.indexOf(right.kind);
    return leftIndex - rightIndex || left.id.localeCompare(right.id);
  });
}
