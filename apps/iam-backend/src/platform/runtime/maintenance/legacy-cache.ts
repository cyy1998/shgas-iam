import {
  createRedisPrefixMaintenanceScope,
  type MaintenanceRemovalRedis,
  type RedisPrefixMaintenanceMode,
  type RedisPrefixMaintenanceReport,
} from "./redis-prefix-cleanup";

export const LEGACY_CACHE_SCOPES = [
  { owner: "client-cache", prefix: "cache:client:", excludePrefixes: [] },
  { owner: "client-snapshot", prefix: "client-snapshot:v1:", excludePrefixes: [] },
  { owner: "subject-access", prefix: "subject-access:v1:", excludePrefixes: [] },
  {
    owner: "subject-facts",
    prefix: "user-document:subject-facts:",
    excludePrefixes: ["user-document:subject-facts:v2:"],
  },
] as const;

export type LegacyCacheMode = RedisPrefixMaintenanceMode;
export type LegacyCacheOwner = (typeof LEGACY_CACHE_SCOPES)[number]["owner"];
export type LegacyCacheOwnerSelection = "all" | LegacyCacheOwner;

export function createLegacyCacheMaintenance(
  redis: MaintenanceRemovalRedis,
  input: { mode: LegacyCacheMode; owner: LegacyCacheOwnerSelection },
  signal: AbortSignal,
): Array<{ name: LegacyCacheOwner; run: () => Promise<RedisPrefixMaintenanceReport> }> {
  return LEGACY_CACHE_SCOPES.filter(({ owner }) => input.owner === "all" || input.owner === owner).map(
    ({ owner, prefix, excludePrefixes }) => ({
      name: owner,
      run: createRedisPrefixMaintenanceScope(redis, prefix, input.mode, signal, { excludePrefixes }),
    }),
  );
}
