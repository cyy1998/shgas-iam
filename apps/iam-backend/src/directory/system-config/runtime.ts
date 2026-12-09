import { firstRow } from "@backend/platform/db/query-utils";
import { systemConfigSections } from "@backend/platform/db/schema/public";
import { eq } from "@backend/platform/db/sql";
import type { SqlSession } from "@backend/platform/unit-of-work";
import {
  parseSystemConfigSectionValue,
  SYSTEM_CONFIG_DEFAULTS,
  type SystemConfigSectionKey,
  type SystemConfigValueMap,
} from "@iam/contracts-directory";

export const SYSTEM_CONFIG_CACHE_TTL_SECONDS = 30;

export function systemConfigCacheKey(sectionKey: SystemConfigSectionKey) {
  return `system-config:v1:section:${sectionKey}`;
}

interface SystemConfigRedis {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string, mode: "EX", ttlSeconds: number) => Promise<unknown>;
  del: (key: string) => Promise<unknown>;
}

interface SystemConfigReaderOptions {
  db: Pick<SqlSession, "select">;
  redis: Pick<SystemConfigRedis, "get" | "set">;
  logger?: { warn: (fields: { event: string; sectionKey: SystemConfigSectionKey }, message: string) => void };
  ttlSeconds?: number;
}

export function createSystemConfigReader({
  db,
  redis,
  logger,
  ttlSeconds = SYSTEM_CONFIG_CACHE_TTL_SECONDS,
}: SystemConfigReaderOptions) {
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1) {
    throw new RangeError("System config cache TTL must be a positive safe integer");
  }

  const inFlight = new Map<SystemConfigSectionKey, Promise<SystemConfigValueMap[SystemConfigSectionKey]>>();

  async function loadSection<K extends SystemConfigSectionKey>(sectionKey: K): Promise<SystemConfigValueMap[K]> {
    const key = systemConfigCacheKey(sectionKey);
    try {
      const cached = await redis.get(key);
      if (cached !== null) return parseSystemConfigSectionValue(sectionKey, JSON.parse(cached));
    } catch {
      logger?.warn({ event: "system_config.cache.read_failed", sectionKey }, "Could not read cached system config");
    }

    const row = firstRow(
      await db
        .select({ value: systemConfigSections.value })
        .from(systemConfigSections)
        .where(eq(systemConfigSections.sectionKey, sectionKey)),
    );
    if (row === null) {
      logger?.warn({ event: "system_config.row_missing", sectionKey }, "System config section is missing");
      return SYSTEM_CONFIG_DEFAULTS[sectionKey];
    }

    let value: SystemConfigValueMap[K];
    try {
      value = parseSystemConfigSectionValue(sectionKey, row.value);
    } catch {
      logger?.warn({ event: "system_config.row_invalid", sectionKey }, "Stored system config section is invalid");
      return SYSTEM_CONFIG_DEFAULTS[sectionKey];
    }

    try {
      await redis.set(key, JSON.stringify(value), "EX", ttlSeconds);
    } catch {
      logger?.warn({ event: "system_config.cache.write_failed", sectionKey }, "Could not cache system config");
    }
    return value;
  }

  return {
    readSection<K extends SystemConfigSectionKey>(sectionKey: K): Promise<SystemConfigValueMap[K]> {
      // Only this method writes to the map, using the same key for the load and its entry.
      const pending = inFlight.get(sectionKey) as Promise<SystemConfigValueMap[K]> | undefined;
      if (pending !== undefined) return pending;

      const load = loadSection(sectionKey).finally(() => {
        inFlight.delete(sectionKey);
      });
      inFlight.set(sectionKey, load);
      return load;
    },
  };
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
