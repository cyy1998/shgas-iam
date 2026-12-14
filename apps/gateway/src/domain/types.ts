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

export type IgnoredReason = "dynamic" | "out_of_scope" | "unmanaged";

export interface IgnoredChange extends PlannedChange {
  reason: IgnoredReason;
}

export interface ChangePlan {
  creates: PlannedChange[];
  updates: PlannedChange[];
  deletes: PlannedChange[];
  ignored: IgnoredChange[];
  conflicts: IgnoredChange[];
}
