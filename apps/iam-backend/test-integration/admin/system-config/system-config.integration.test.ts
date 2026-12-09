import { describe, expect, test } from "bun:test";
import { createSystemConfigReader } from "@backend/directory/system-config/runtime";
import { systemConfigSections } from "@backend/platform/db/schema/public";
import { eq } from "@backend/platform/db/sql";
import { seedOrganization, seedPosition, seedUser } from "@backend/platform/db/testing/seed";
import {
  readAdminError,
  readAdminResult,
  requestAdminMutation,
  requestAdminQuery,
} from "@backend/surfaces/admin/testing/admin-rpc";
import { CommonErrorCode, PositionStatus } from "@iam/contracts-core";
import {
  DirectoryErrorCode,
  SYSTEM_CONFIG_DEFAULTS,
  SYSTEM_CONFIG_SECTION_KEYS,
  type UpdateSystemConfigSectionInput,
  UpdateSystemConfigSectionResultSchema,
} from "@iam/contracts-directory";
import { grantAdminRole, useFullStackAdminHarness } from "../support/admin-harness";

describe("Admin system configuration", () => {
  const start = useFullStackAdminHarness();

  async function signInAs(role: "iam:admin" | "iam:hr-admin" = "iam:admin") {
    const { app, db, redis, signIn } = await start();
    const user = await seedUser(db);
    const organization = await seedOrganization(db);
    await grantAdminRole(db, user.id, organization.id, role);
    const headers = await signIn(user);

    return {
      db,
      redis,
      user,
      list: () => requestAdminQuery(app, "admin.systemConfig.list", {}, headers),
      update: (input: UpdateSystemConfigSectionInput) =>
        requestAdminMutation(app, "admin.systemConfig.update", input, headers),
      capabilities: () => requestAdminQuery(app, "admin.authorization.capabilitySummary", {}, headers),
    };
  }

  test("lists every section with its default value and current version for a full admin", async () => {
    const { list, capabilities } = await signInAs();
    const response = await list();
    expect(response.status).toBe(200);
    expect(await readAdminResult(response)).toMatchObject(
      SYSTEM_CONFIG_SECTION_KEYS.map((sectionKey) => ({
        sectionKey,
        version: 1,
        value: SYSTEM_CONFIG_DEFAULTS[sectionKey],
        defaultValue: SYSTEM_CONFIG_DEFAULTS[sectionKey],
      })),
    );
    const summary = await capabilities();
    expect(summary.status).toBe(200);
    expect(await readAdminResult(summary)).toMatchObject({ visibleModules: expect.arrayContaining(["systemConfig"]) });
  });

  test("commits the new value and sanitized audit and invalidates the runtime cache before responding", async () => {
    const { db, redis, user, update } = await signInAs();
    const { posCode } = await seedPosition(db, { status: PositionStatus.Enable });
    const sectionKey = "purveyor_registration";
    const defaultValue = SYSTEM_CONFIG_DEFAULTS[sectionKey];
    const value = {
      ...defaultValue,
      defaultPositionCode: posCode,
      portalUrl: "https://example.test:8443/portal?reference=redacted#internal",
    };
    const key = `system-config:v1:section:${sectionKey}`;
    await db.insert(systemConfigSections).values({ sectionKey, value: defaultValue }).onConflictDoNothing();
    const reader = createSystemConfigReader({ db, redis });
    expect(await reader.readSection(sectionKey)).toEqual(defaultValue);
    expect(await redis.get(key)).not.toBeNull();

    const response = await update({ sectionKey, expectedVersion: 1, value });
    expect(response.status).toBe(200);
    expect(await readAdminResult(response)).toEqual({
      changed: true,
      result: { sectionKey, value, defaultValue, version: 2, updateTime: expect.any(String) },
    });
    expect(
      await db.select().from(systemConfigSections).where(eq(systemConfigSections.sectionKey, sectionKey)),
    ).toMatchObject([{ sectionKey, version: 2, value }]);
    expect(await redis.get(key)).toBeNull();
    expect(await reader.readSection(sectionKey)).toEqual(value);
    const audits = await db.query.auditLogs.findMany({ where: { action: "system_config.update" } });
    expect(audits).toMatchObject([
      {
        actorUserId: user.id,
        targetType: "system_config",
        targetCode: sectionKey,
        details: {
          sectionKey,
          previousVersion: 1,
          version: 2,
          changes: { portalUrl: { from: defaultValue.portalUrl, to: "https://example.test:8443/portal" } },
        },
      },
    ]);
    expect(JSON.stringify(audits)).not.toContain("reference=redacted");
    expect(JSON.stringify(audits)).not.toContain("#internal");
  });

  test("keeps the version and audit count for a no-op and rejects a stale write", async () => {
    const { db, update } = await signInAs();
    const sectionKey = "account_policy";
    const value = { generatedPasswordLength: 16 };
    const initial = await update({ sectionKey, expectedVersion: 1, value });
    expect(initial.status).toBe(200);
    const committed = UpdateSystemConfigSectionResultSchema.parse(await readAdminResult(initial));
    expect(committed).toMatchObject({ changed: true, result: { version: 2, value } });

    const noChange = await update({ sectionKey, expectedVersion: 2, value });
    expect(noChange.status).toBe(200);
    expect(await readAdminResult(noChange)).toEqual({ changed: false, result: committed.result });

    const stale = await update({ sectionKey, expectedVersion: 1, value: { generatedPasswordLength: 20 } });
    expect(stale.status).toBe(409);
    expect(await readAdminError(stale)).toMatchObject({ serviceCode: DirectoryErrorCode.SystemConfigVersionConflict });
    expect(
      await db.select().from(systemConfigSections).where(eq(systemConfigSections.sectionKey, sectionKey)),
    ).toMatchObject([{ version: 2, value }]);
    expect(await db.query.auditLogs.findMany({ where: { action: "system_config.update" } })).toHaveLength(1);
  });

  test("requires an existing enabled position code for supplier registration", async () => {
    const { db, update } = await signInAs();
    const disabled = await seedPosition(db, { status: PositionStatus.Disable });
    const enabled = await seedPosition(db, { status: PositionStatus.Enable });
    const setPosition = (defaultPositionCode: string) =>
      update({
        sectionKey: "purveyor_registration",
        expectedVersion: 1,
        value: { ...SYSTEM_CONFIG_DEFAULTS.purveyor_registration, defaultPositionCode },
      });

    for (const code of ["missing-position", disabled.posCode]) {
      const rejected = await setPosition(code);
      expect(rejected.status).toBe(400);
      expect(await readAdminError(rejected)).toMatchObject({ serviceCode: CommonErrorCode.BadRequest });
    }
    const accepted = await setPosition(enabled.posCode);
    expect(accepted.status).toBe(200);
    expect(await readAdminResult(accepted)).toMatchObject({
      changed: true,
      result: { version: 2, value: { defaultPositionCode: enabled.posCode } },
    });
  });

  test("denies both procedures to HR and hides the configuration module", async () => {
    const { list, update, capabilities } = await signInAs("iam:hr-admin");
    const response = await capabilities();
    expect(response.status).toBe(200);
    expect(await readAdminResult(response)).toMatchObject({
      visibleModules: ["user", "organization", "organizationResponsibility", "position", "employment"],
    });

    const listed = await list();
    const updated = await update({
      sectionKey: "account_policy",
      expectedVersion: 1,
      value: { generatedPasswordLength: 20 },
    });
    for (const denied of [listed, updated]) {
      expect(denied.status).toBe(403);
      expect(await readAdminError(denied)).toMatchObject({ serviceCode: CommonErrorCode.Forbidden });
    }
  });
});
