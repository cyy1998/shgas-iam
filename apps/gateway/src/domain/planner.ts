import { normalizeForCompare, stableStringify } from "./normalize";
import { classifyRemoteOwnership } from "./ownership-policy";
import { getResourceId, resourceDefinitions } from "./resources";
import type { ChangePlan, LoadedManifest, ManifestObject, PlannedChange, ResourceKind } from "./types";

export function planChanges(manifest: LoadedManifest, remote: Record<ResourceKind, ManifestObject[]>): ChangePlan {
  const plan: ChangePlan = {
    creates: [],
    updates: [],
    deletes: [],
    ignored: [],
    conflicts: [],
  };

  for (const definition of resourceDefinitions) {
    const desired = new Map<string, ManifestObject>();

    for (const resource of manifest.resources[definition.kind]) {
      const id = getResourceId(definition, resource);
      if (id) {
        desired.set(id, resource);
      }
    }

    const remoteById = new Map<string, ManifestObject>();
    for (const resource of remote[definition.kind] ?? []) {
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

  return plan;
}

export function sortChanges<T extends PlannedChange>(changes: T[], order: ResourceKind[]): T[] {
  return [...changes].sort((left, right) => {
    const leftIndex = order.indexOf(left.kind);
    const rightIndex = order.indexOf(right.kind);
    return leftIndex - rightIndex || left.id.localeCompare(right.id);
  });
}
