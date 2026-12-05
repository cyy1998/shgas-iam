import { GenericClientRuntimeDtoSchema, toGenericClientRuntimeDto } from "@backend/directory/domain/client";
import type { DbClient } from "@backend/platform/db";
import { type ClientSnapshotsOptions, createClientSnapshotInvalidation, createClientSnapshots } from "./composition";
import type { ClientSnapshotRedis } from "./contract";
import {
  createGenericClientCache,
  createGenericClientCacheInvalidation,
  type GenericClientCacheRedis,
} from "./generic-cache";
import { createClientSnapshotRepository, createGenericClientRepository } from "./internal/postgres";

export function createClientSnapshotRuntime(options: {
  db: DbClient;
  redis: ClientSnapshotRedis;
  ttlSeconds?: number;
  logger?: ClientSnapshotsOptions["logger"];
}) {
  const source = createClientSnapshotRepository(options.db);
  const snapshots = createClientSnapshots({
    redis: options.redis,
    source,
    ttlSeconds: options.ttlSeconds,
    logger: options.logger,
  });
  return { ...snapshots, listEnabledSsoRedirectTargets: source.listEnabledSsoRedirectTargets };
}

export function createGenericClientRuntime(options: {
  db: DbClient;
  redis: GenericClientCacheRedis;
  ttlSeconds?: number;
}) {
  return createGenericClientCache({
    redis: options.redis,
    schema: GenericClientRuntimeDtoSchema,
    source: createGenericClientRepository(options.db, toGenericClientRuntimeDto),
    ttlSeconds: options.ttlSeconds,
  });
}

export function createClientCacheInvalidationRuntime(options: {
  redis: ClientSnapshotRedis;
  logger?: ClientSnapshotsOptions["logger"];
}) {
  return {
    invalidateRuntimeSnapshot: createClientSnapshotInvalidation(options),
    ...createGenericClientCacheInvalidation({ redis: options.redis }),
  };
}

export type ClientCacheInvalidationRuntime = ReturnType<typeof createClientCacheInvalidationRuntime>;
