import type { ValidationIssueCode } from "./validation-issue";

export type ResourceKind =
  | "routes"
  | "upstreams"
  | "plugin_metadata"
  | "services"
  | "plugin_configs"
  | "consumers"
  | "ssls";

export type ManifestObject = Record<string, unknown>;
export function isRecord(value: unknown): value is ManifestObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type EnvMap = Record<string, string | undefined>;

export interface ResourceCompareRules {
  ignoreFields: string[];
  defaultValues: Record<string, unknown>;
}

export interface ResourceDefinition {
  kind: ResourceKind;
  topKey: string;
  endpoint: string;
  idFields: string[];
  syncOrder: number;
  compare: ResourceCompareRules;
}

export interface ManifestScope {
  env: string;
  app: string;
}

export interface LoadedManifest {
  env: string;
  scope: ManifestScope;
  manifest: string;
  source: ManifestObject;
  resources: Record<ResourceKind, ManifestObject[]>;
}

export interface ValidationIssue {
  code: ValidationIssueCode;
  file: string;
  path: string;
}

export interface PlannedChange {
  kind: ResourceKind;
  id: string;
  desired?: ManifestObject;
  remote?: ManifestObject;
}

export interface RemoteInvalidItem {
  readonly kind: ResourceKind;
  readonly id: string;
  readonly labels?: Readonly<{ env?: string; app?: string }>;
}

export interface RemoteInventory {
  readonly resources: Record<ResourceKind, ManifestObject[]>;
  readonly invalidItems: readonly RemoteInvalidItem[];
}

export type IgnoredReason = "dynamic" | "out_of_scope" | "unmanaged" | "unreadable";

export type TrafficConflictReason = "route_overlap" | "sni_overlap";

export interface TrafficConflict {
  kind: "routes" | "ssls";
  id: string;
  conflictingId: string;
  owner: Exclude<IgnoredReason, "unreadable">;
  reason: TrafficConflictReason;
}

export interface IgnoredChange extends PlannedChange {
  reason: IgnoredReason;
}

export interface ChangePlan {
  creates: PlannedChange[];
  updates: PlannedChange[];
  deletes: PlannedChange[];
  ignored: IgnoredChange[];
  conflicts: IgnoredChange[];
  invalidScopeItems: RemoteInvalidItem[];
  trafficConflicts: TrafficConflict[];
}
