import { expect, test } from "bun:test";
import { SYSTEM_CONFIG_DEFAULTS, SYSTEM_CONFIG_SECTION_KEYS } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import { createSystemConfigAdminCore } from "../internal/admin-core";

const sectionKey = "purveyor_registration";
const defaults = SYSTEM_CONFIG_DEFAULTS[sectionKey];
const change = { sectionKey, expectedVersion: 3, value: defaults } as const;

function fixture(initial: Record<string, unknown> = defaults, enabledCode = "P001") {
  let row = { id: 1, sectionKey: change.sectionKey, value: initial, version: 3, updateTime: new Date(0) };
  const audits: unknown[] = [];
  const admin = createSystemConfigAdminCore<void>({
    list: async () => [row],
    transaction: (_, run) =>
      run({
        lock: async () => row,
        hasEnabledPosition: async (code) => code === enabledCode,
        async update(id, value, version) {
          row = { ...row, id, value, version, updateTime: new Date(1000) };
          return row;
        },
        async recordChange(id, audit) {
          audits.push({ id, ...audit });
        },
      }),
  });
  return { admin, audits };
}

test("missing sections inherit the defaults, invalid sections can be repaired at the stored version", async () => {
  const { admin, audits } = fixture({ portalUrl: "invalid" });
  const sections = await admin.listSections();
  expect(sections.map((s) => s.sectionKey)).toEqual([...SYSTEM_CONFIG_SECTION_KEYS]);
  expect(sections.find((s) => s.sectionKey === "session")).toMatchObject({
    value: SYSTEM_CONFIG_DEFAULTS.session,
    version: 1,
    updateTime: null,
  });
  expect(sections.find((s) => s.sectionKey === sectionKey)).toMatchObject({
    value: defaults,
    version: 3,
    updateTime: new Date(0).toISOString(),
  });
  expect(await admin.updateSection(change)).toMatchObject({ changed: true, result: { value: defaults, version: 4 } });
  expect(audits).toMatchObject([
    {
      id: 1,
      sectionKey,
      previousVersion: 3,
      version: 4,
      changes: { portalUrl: { from: "[invalid-url]", to: defaults.portalUrl } },
    },
  ]);
});

test("version and enabled position are required even on a no-op", async () => {
  const { admin, audits } = fixture();
  expect(await admin.updateSection(change)).toMatchObject({ changed: false, result: { version: 3 } });
  expect(await captureRejection(admin.updateSection({ ...change, expectedVersion: 2 }))).toMatchObject({
    code: "SYSTEM_CONFIG.VERSION_CONFLICT",
    httpStatus: 409,
  });
  expect(
    await captureRejection(admin.updateSection({ ...change, value: { ...defaults, defaultPositionCode: "P002" } })),
  ).toMatchObject({ httpStatus: 400 });
  expect(await captureRejection(fixture(defaults, "P002").admin.updateSection(change))).toMatchObject({
    httpStatus: 400,
  });
  expect(
    await captureRejection(admin.updateSection({ ...change, value: { ...defaults, portalUrl: "invalid" } })),
  ).toMatchObject({ name: "ZodError" });
  expect(audits).toEqual([]);
});

test("stores the submitted URL but redacts credentials, query and fragment in both halves of the audit", async () => {
  const { admin, audits } = fixture({ ...defaults, portalUrl: "https://old:secret@example.org/a?key=old#token" });
  const portalUrl = "https://new:secret@example.org/b?key=new#token";
  const value = { ...defaults, portalUrl };
  expect(await admin.updateSection({ ...change, value })).toMatchObject({
    changed: true,
    result: { value, version: 4 },
  });
  expect(audits).toEqual([
    {
      id: 1,
      sectionKey,
      previousVersion: 3,
      version: 4,
      changes: { portalUrl: { from: "https://example.org/a", to: "https://example.org/b" } },
    },
  ]);
});
