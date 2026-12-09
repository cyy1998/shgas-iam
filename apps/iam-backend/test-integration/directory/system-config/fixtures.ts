import type { Database } from "@backend/platform/db";
import { systemConfigSections } from "@backend/platform/db/schema/public";
import { sql } from "@backend/platform/db/sql";
import {
  SYSTEM_CONFIG_DEFAULTS,
  type SystemConfigSectionKey,
  type SystemConfigValueMap,
} from "@iam/contracts-directory";

export async function setSystemConfigSection<K extends SystemConfigSectionKey>(
  db: Database,
  sectionKey: K,
  overrides: Partial<SystemConfigValueMap[K]>,
) {
  const value = { ...SYSTEM_CONFIG_DEFAULTS[sectionKey], ...overrides };
  await db
    .insert(systemConfigSections)
    .values({ sectionKey, value })
    .onConflictDoUpdate({
      target: systemConfigSections.sectionKey,
      set: { value, version: sql`${systemConfigSections.version} + 1` },
    });
}
