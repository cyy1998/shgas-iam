import { GenericClientRuntimeDtoSchema, toGenericClientRuntimeDto } from "@backend/directory/domain/client";
import type { DbClient } from "@backend/platform/db";
import { type ClientSnapshotsOptions, createClientSnapshotInvalidation, createClientSnapshots } from "./composition";
import type { ClientSnapshotRedis } from "./contract";
import {
  createGenericClientCache,
  createGenericClientCacheInvalidation,
  type GenericClientCacheRedis,
} from "./generic-cache";

function lazyRepository<T>(create: (adapter: typeof import("./internal/postgres")) => T) {
  let repository: Promise<T> | undefined;
  return () => {
    if (!repository) {
      repository = import("./internal/postgres").then(create).catch((error) => {
        repository = undefined;
        throw error;
      });
    }
    return repository;
  };
}

export function createClientSnapshotRuntime(options: {
  db: DbClient;
  redis: ClientSnapshotRedis;
  ttlSeconds?: number;
  logger?: ClientSnapshotsOptions["logger"];
}) {
  const source = lazyRepository(({ createClientSnapshotRepository }) => createClientSnapshotRepository(options.db));
  const snapshots = createClientSnapshots({
    redis: options.redis,
    source: {
      loadClient: async (code) => (await source()).loadClient(code),
    },
    ttlSeconds: options.ttlSeconds,
    logger: options.logger,
  });
  return {
    ...snapshots,
    credentials: {
      loadActiveSlots: async (clientCode: string) => (await source()).loadActiveSlots(clientCode),
      recordPreviousSlotUsed: async (id: string, now: string, cutoff: string) =>
        (await source()).recordPreviousSlotUsed(id, now, cutoff),
    },
    listEnabledSsoRedirectTargets: async () => (await source()).listEnabledSsoRedirectTargets(),
  };
}

export function createGenericClientRuntime(options: {
  db: DbClient;
  redis: GenericClientCacheRedis;
  ttlSeconds?: number;
}) {
  const source = lazyRepository(({ createGenericClientRepository }) =>
    createGenericClientRepository(options.db, toGenericClientRuntimeDto),
  );
  return createGenericClientCache({
    redis: options.redis,
    schema: GenericClientRuntimeDtoSchema,
    source: {
      getClientByCode: async (code) => (await source()).getClientByCode(code),
      getClientBySecret: async (secret) => (await source()).getClientBySecret(secret),
    },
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
