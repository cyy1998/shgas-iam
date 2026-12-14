import { resolveScopeCapabilities } from "./scope-policy";
import { type IgnoredReason, isRecord, type ManifestObject, type ManifestScope, type ResourceKind } from "./types";

export const ownershipPolicy = {
  managedBy: "shgas-iam",
  repoSource: "repo-manifest",
  dynamicSource: "dynamic-registry",
  labelKeys: {
    managedBy: "managed_by",
    source: "source",
    env: "env",
    app: "app",
  },
} as const;

export function classifyRemoteOwnership(
  kind: ResourceKind,
  resource: ManifestObject,
  scope: ManifestScope,
): Exclude<IgnoredReason, "unreadable"> | "owned" {
  const { labels } = resource;
  const { managedBy, dynamicSource, repoSource, labelKeys } = ownershipPolicy;
  if (!isRecord(labels) || labels[labelKeys.managedBy] !== managedBy) return "unmanaged";
  if (labels[labelKeys.source] === dynamicSource) return "dynamic";
  if (labels[labelKeys.source] !== repoSource) return "unmanaged";
  if (kind === "plugin_metadata" && !resolveScopeCapabilities(scope).canManagePluginMetadata) return "out_of_scope";
  return labels[labelKeys.env] === scope.env && labels[labelKeys.app] === scope.app ? "owned" : "out_of_scope";
}
