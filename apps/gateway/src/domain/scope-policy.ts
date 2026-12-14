import type { ManifestScope } from "./types";

export interface ScopeCapabilities {
  readonly canManagePluginMetadata: boolean;
  readonly canPublishCrossClientSsoCallbacks: boolean;
  readonly enforcesIamLoggingPolicy: boolean;
}

export function resolveScopeCapabilities(scope: ManifestScope): ScopeCapabilities {
  const isIam = scope.app === "iam";
  return {
    canManagePluginMetadata: isIam,
    canPublishCrossClientSsoCallbacks: isIam,
    enforcesIamLoggingPolicy: isIam,
  };
}
