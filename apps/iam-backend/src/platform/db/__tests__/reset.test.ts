import { expect, test } from "bun:test";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { defaultResponsibilityTypes, defaultSystemConfigSections } from "../reset-presets";

test("重置预置数据覆盖两种组织责任及迁移中的六项初始系统配置", async () => {
  expect(defaultResponsibilityTypes.map(({ code, assignmentCardinality }) => [code, assignmentCardinality])).toEqual([
    ["head", "single"],
    ["supervising", "multiple"],
  ]);
  const migration = await Bun.file(
    new URL("../migrations/20261209123952_add_system_config_sections/migration.sql", import.meta.url),
  ).text();
  const rows = [...migration.matchAll(/\('([a-z_]+)', '([^']+)', (\d+)\)/g)].map(([, sectionKey, json, version]) => ({
    sectionKey,
    value: JSON.parse(json ?? ""),
    version: Number(version),
  }));
  expect(rows).toHaveLength(6);
  expect(rows).toEqual(defaultSystemConfigSections);
  expect(Object.fromEntries(rows.map(({ sectionKey, value }) => [sectionKey, value]))).toEqual(SYSTEM_CONFIG_DEFAULTS);
});
