import {
  parseSystemConfigSectionValue,
  SYSTEM_CONFIG_DEFAULTS,
  type SystemConfigSectionKey,
  type SystemConfigValueMap,
} from "@iam/contracts-directory";

export const SYSTEM_CONFIG_CACHE_TTL_SECONDS = 30;

export interface SystemConfigRuntimeOptions {
  readStored: (key: SystemConfigSectionKey) => Promise<{ value: unknown } | null>;
  readCache: (key: SystemConfigSectionKey) => Promise<string | null>;
  writeCache: (key: SystemConfigSectionKey, value: string, ttlSeconds: number) => Promise<unknown>;
  logger?: { warn: (fields: { event: string; sectionKey: SystemConfigSectionKey }, message: string) => void };
  ttlSeconds?: number;
}

export function createSystemConfigReaderCore({
  readStored,
  readCache,
  writeCache,
  logger,
  ttlSeconds = SYSTEM_CONFIG_CACHE_TTL_SECONDS,
}: SystemConfigRuntimeOptions) {
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1) {
    throw new RangeError("System config cache TTL must be a positive safe integer");
  }

  const inFlight = new Map<SystemConfigSectionKey, Promise<SystemConfigValueMap[SystemConfigSectionKey]>>();

  async function loadSection<K extends SystemConfigSectionKey>(sectionKey: K): Promise<SystemConfigValueMap[K]> {
    try {
      const cached = await readCache(sectionKey);
      if (cached !== null) return parseSystemConfigSectionValue(sectionKey, JSON.parse(cached));
    } catch {
      logger?.warn({ event: "system_config.cache.read_failed", sectionKey }, "Could not read cached system config");
    }

    const row = await readStored(sectionKey);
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
      await writeCache(sectionKey, JSON.stringify(value), ttlSeconds);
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
