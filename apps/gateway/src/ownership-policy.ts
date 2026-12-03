import type { IgnoredReason, ManifestObject, ManifestScope, ResourceKind } from "./types";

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
): IgnoredReason | "owned" {
  const { labels } = resource;
  const { managedBy, dynamicSource, repoSource, labelKeys } = ownershipPolicy;
  if (!isRecord(labels) || labels[labelKeys.managedBy] !== managedBy) return "unmanaged";
  if (labels[labelKeys.source] === dynamicSource) return "dynamic";
  if (labels[labelKeys.source] !== repoSource) return "unmanaged";
  if (kind === "plugin_metadata" && scope.app !== "iam") return "out_of_scope";
  return labels[labelKeys.env] === scope.env && labels[labelKeys.app] === scope.app ? "owned" : "out_of_scope";
}

function isRecord(value: unknown): value is ManifestObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
