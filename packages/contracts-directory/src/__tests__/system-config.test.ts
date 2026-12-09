import { expect, test } from "bun:test";
import {
  parseSystemConfigSectionValue,
  SYSTEM_CONFIG_DEFAULTS,
  SYSTEM_CONFIG_SECTION_KEYS,
  SystemConfigSectionKeySchema,
  SystemConfigSectionRecordSchema,
  SystemConfigValueSchemaBySection,
  UpdateSystemConfigSectionInputSchema,
  UpdateSystemConfigSectionResultSchema,
} from "../index";

test("publishes the defaults for the six system config sections", () => {
  expect(SYSTEM_CONFIG_DEFAULTS).toEqual({
    login_restriction: { failureThreshold: 5, failureWindowSeconds: 1800, restrictionDurationSeconds: 1800 },
    sms_challenge: {
      ttlSeconds: 300,
      maxAttempts: 5,
      cooldownSeconds: 60,
      hourlyLimit: 5,
      dailyLimit: 10,
      sendIpRateLimit: 10,
      sendIpWindowMs: 60_000,
    },
    human_verification: {
      capEnabled: true,
      imageCaptchaEnabled: true,
      windowSeconds: 600,
      loginFailureThreshold: 3,
      lookupThreshold: 20,
      capChallengeCount: 50,
      capChallengeDifficulty: 4,
      imageCaptchaIpRateLimit: 120,
    },
    session: { userSessionTtlSeconds: 86_400, clientSessionTtlSeconds: 86_400 },
    account_policy: { generatedPasswordLength: 8 },
    purveyor_registration: {
      portalUrl: "https://tender.shgas.com.cn/tender-portal/",
      welcomeSignName: "上海燃气有限公司",
      defaultPositionCode: "P001",
    },
  });
});

test.each(SYSTEM_CONFIG_SECTION_KEYS)("validates complete values and rejects unknown fields for %s", (sectionKey) => {
  const schema = SystemConfigValueSchemaBySection[sectionKey];
  const value = SYSTEM_CONFIG_DEFAULTS[sectionKey];
  expect(parseSystemConfigSectionValue(sectionKey, value)).toEqual(value);
  expect(schema.safeParse({ ...value, unexpected: true }).success).toBe(false);
  expect(schema.safeParse({}).success).toBe(false);
  const input = { sectionKey, expectedVersion: 1, value };
  expect(UpdateSystemConfigSectionInputSchema.safeParse(input).success).toBe(true);
});

test("checks policy types and numeric limits", () => {
  const schemas = SystemConfigValueSchemaBySection;
  expect(
    schemas.login_restriction.safeParse({ ...SYSTEM_CONFIG_DEFAULTS.login_restriction, failureThreshold: 101 }).success,
  ).toBe(false);
  expect(
    schemas.login_restriction.safeParse({ ...SYSTEM_CONFIG_DEFAULTS.login_restriction, failureWindowSeconds: 1.5 })
      .success,
  ).toBe(false);
  expect(
    schemas.sms_challenge.safeParse({ ...SYSTEM_CONFIG_DEFAULTS.sms_challenge, sendIpWindowMs: 999 }).success,
  ).toBe(false);
  expect(
    schemas.human_verification.safeParse({ ...SYSTEM_CONFIG_DEFAULTS.human_verification, capEnabled: "true" }).success,
  ).toBe(false);
  expect(
    schemas.human_verification.safeParse({ ...SYSTEM_CONFIG_DEFAULTS.human_verification, capChallengeDifficulty: 9 })
      .success,
  ).toBe(false);
  expect(
    schemas.session.safeParse({ ...SYSTEM_CONFIG_DEFAULTS.session, clientSessionTtlSeconds: 315_360_001 }).success,
  ).toBe(false);
  expect(schemas.account_policy.safeParse({ generatedPasswordLength: 7 }).success).toBe(false);
  expect(schemas.account_policy.safeParse({ generatedPasswordLength: 64 }).success).toBe(true);
});

test("requires the daily SMS limit to cover the hourly limit", () => {
  const schema = SystemConfigValueSchemaBySection.sms_challenge;
  const value = { ...SYSTEM_CONFIG_DEFAULTS.sms_challenge, hourlyLimit: 11 };
  const parsed = schema.safeParse(value);
  expect(parsed.error?.issues[0]?.path).toEqual(["dailyLimit"]);
  expect(schema.safeParse({ ...value, dailyLimit: 11 }).success).toBe(true);
});

test.each(["http://127.0.0.1:8080/portal", "http://[::1]/", "http://localhost", "https://tender-intranet/portal"])(
  "accepts HTTP(S) hostnames and addresses such as %s and trims registration text",
  (portalUrl) => {
    const parsed = parseSystemConfigSectionValue("purveyor_registration", {
      portalUrl,
      welcomeSignName: "  上海燃气  ",
      defaultPositionCode: " P001 ",
    });
    expect(parsed).toEqual({ portalUrl, welcomeSignName: "上海燃气", defaultPositionCode: "P001" });
  },
);

test.each([
  "ftp://tender-intranet/",
  "https:///tender-intranet",
  "https:localhost",
  "  https://tender-intranet/",
  "https://tender-intranet/a b",
  "https://tender-intranet/a\nb",
  "https://tender-intranet/a\u007fb",
  "https://tender-intranet/a\\b",
  `https://tender-intranet/${"a".repeat(500)}`,
])("rejects an invalid portal URL %j", (portalUrl) => {
  expect(
    SystemConfigValueSchemaBySection.purveyor_registration.safeParse({
      ...SYSTEM_CONFIG_DEFAULTS.purveyor_registration,
      portalUrl,
    }).success,
  ).toBe(false);
});

test("ties command and result value shapes to their section key", () => {
  const value = { generatedPasswordLength: 16 };
  expect(SystemConfigSectionKeySchema.safeParse("unknown").success).toBe(false);
  expect(
    UpdateSystemConfigSectionInputSchema.safeParse({ sectionKey: "session", expectedVersion: 1, value }).success,
  ).toBe(false);
  expect(
    UpdateSystemConfigSectionInputSchema.safeParse({ sectionKey: "account_policy", expectedVersion: 0, value }).success,
  ).toBe(false);
  const record = {
    sectionKey: "account_policy",
    value,
    defaultValue: { generatedPasswordLength: 8 },
    version: 2,
    updateTime: "2026-12-09T09:00:00.000Z",
  } as const;
  expect(UpdateSystemConfigSectionResultSchema.parse({ changed: true, result: record })).toEqual({
    changed: true,
    result: record,
  });
  expect(
    SystemConfigSectionRecordSchema.safeParse({ ...record, defaultValue: SYSTEM_CONFIG_DEFAULTS.session }).success,
  ).toBe(false);
});
