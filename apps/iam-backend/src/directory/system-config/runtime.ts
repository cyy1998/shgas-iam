import type { SqlSession } from "@backend/platform/db";
import { firstRow } from "@backend/platform/db/query-utils";
import { systemConfigSections } from "@backend/platform/db/schema/public";
import { eq } from "@backend/platform/db/sql";
import type { SystemConfigSectionKey } from "@iam/contracts-directory";
import { createSystemConfigReaderCore, type SystemConfigRuntimeOptions } from "./internal/runtime-core";

export { SYSTEM_CONFIG_CACHE_TTL_SECONDS } from "./internal/runtime-core";

export function systemConfigCacheKey(sectionKey: SystemConfigSectionKey) {
  return `system-config:v1:section:${sectionKey}`;
}

interface SystemConfigRedis {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string, mode: "EX", ttlSeconds: number) => Promise<unknown>;
  del: (key: string) => Promise<unknown>;
}

interface SystemConfigReaderOptions extends Pick<SystemConfigRuntimeOptions, "logger" | "ttlSeconds"> {
  db: Pick<SqlSession, "select">;
  redis: Pick<SystemConfigRedis, "get" | "set">;
}

export function createSystemConfigReader({ db, redis, logger, ttlSeconds }: SystemConfigReaderOptions) {
  return createSystemConfigReaderCore({
    logger,
    ttlSeconds,
    readCache: (key) => redis.get(systemConfigCacheKey(key)),
    writeCache: (key, value, ttl) => redis.set(systemConfigCacheKey(key), value, "EX", ttl),
    readStored: async (key) =>
      firstRow(
        await db
          .select({ value: systemConfigSections.value })
          .from(systemConfigSections)
          .where(eq(systemConfigSections.sectionKey, key)),
      ),
  });
}

export function createSystemConfigCacheInvalidation({
  redis,
  logger,
}: {
  redis: Pick<SystemConfigRedis, "del">;
  logger?: SystemConfigReaderOptions["logger"];
}) {
  return {
    async invalidateSection(sectionKey: SystemConfigSectionKey): Promise<void> {
      try {
        await redis.del(systemConfigCacheKey(sectionKey));
      } catch {
        logger?.warn(
          { event: "system_config.cache.invalidation_failed", sectionKey },
          "Could not invalidate cached system config",
        );
      }
    },
  };
}
