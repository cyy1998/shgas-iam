import { type SystemConfigSectionKey, SystemConfigSectionKeySchema } from "@iam/contracts-directory";
import { sql } from "drizzle-orm";
import { bigint, check, jsonb, snakeCase, unique, varchar } from "drizzle-orm/pg-core";
import { createInsertSchema, createSelectSchema, createUpdateSchema } from "drizzle-orm/zod";
import { z } from "zod";
import { baseColumns } from "../_shared/base-columns";

export const systemConfigSections = snakeCase.table(
  "system_config_section",
  {
    id: baseColumns.id,
    sectionKey: varchar({ length: 64 }).$type<SystemConfigSectionKey>().notNull(),
    value: jsonb().$type<Record<string, unknown>>().notNull(),
    version: bigint({ mode: "number" }).notNull().default(1),
    createTime: baseColumns.createTime,
    updateTime: baseColumns.updateTime,
  },
  (table) => [
    unique("system_config_section_key_unique").on(table.sectionKey),
    check(
      "system_config_section_key_check",
      sql`${table.sectionKey} IN ('login_restriction', 'sms_challenge', 'human_verification', 'session', 'account_policy', 'purveyor_registration')`,
    ),
    check("system_config_section_version_check", sql`${table.version} >= 1`),
    check("system_config_section_value_object_check", sql`jsonb_typeof(${table.value}) = 'object'`),
  ],
);

const systemConfigSchemaRefinements = {
  sectionKey: () => SystemConfigSectionKeySchema,
  value: () => z.record(z.string(), z.unknown()),
  version: () => z.int().positive(),
};

export const selectSystemConfigSectionSchema = createSelectSchema(systemConfigSections, systemConfigSchemaRefinements);
export const insertSystemConfigSectionSchema = createInsertSchema(
  systemConfigSections,
  systemConfigSchemaRefinements,
).omit({
  id: true,
  createTime: true,
  updateTime: true,
});
export const updateSystemConfigSectionSchema = createUpdateSchema(
  systemConfigSections,
  systemConfigSchemaRefinements,
).omit({
  id: true,
  sectionKey: true,
  createTime: true,
  updateTime: true,
});
