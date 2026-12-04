import type { MaintenanceRemovalRedis } from "@backend/identity/session-kernel/maintenance";
import { createSessionClearScope, type SessionClearMode } from "./internal/offline";

interface SessionClearScope {
  mode: SessionClearMode;
  owner: "all" | "kernel" | "custom-sso" | "oidc";
  kernelNamespace?: string;
  customNamespace?: string;
  oidcNamespace?: string;
}

export function createSessionClearMaintenance(
  redis: MaintenanceRemovalRedis,
  input: SessionClearScope,
  signal: AbortSignal,
) {
  const owners = [];
  const scopes = [
    { owner: "kernel", namespace: input.kernelNamespace, keyFamily: "unified" },
    { owner: "custom-sso", namespace: input.customNamespace, keyFamily: "custom-sso" },
    { owner: "oidc", namespace: input.oidcNamespace, keyFamily: "oidc" },
  ];
  for (const { owner, namespace, keyFamily } of scopes) {
    if (input.owner !== "all" && input.owner !== owner) continue;
    if (!namespace) throw new Error("Maintenance scope is incomplete");
    const prefix = `${namespace}:${keyFamily}:`;
    owners.push({ name: `unified-${owner}`, run: createSessionClearScope(redis, prefix, input.mode, signal) });
  }
  return owners;
}
