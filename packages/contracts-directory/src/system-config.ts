import { z } from "zod";
import { createAdminMutationResultSchema } from "./admin-mutation";

export const SYSTEM_CONFIG_SECTION_KEYS = [
  "login_restriction",
  "sms_challenge",
  "human_verification",
  "session",
  "account_policy",
  "purveyor_registration",
] as const;

export const SystemConfigSectionKeySchema = z.enum(SYSTEM_CONFIG_SECTION_KEYS);
export type SystemConfigSectionKey = z.infer<typeof SystemConfigSectionKeySchema>;

const seconds = z.int().min(1).max(86_400);
const sessionSeconds = z.int().min(1).max(315_360_000);
const requiredText = z.string().trim().min(1).max(64);

export const LoginRestrictionConfigSchema = z.strictObject({
  failureThreshold: z.int().min(1).max(100),
  failureWindowSeconds: seconds,
  restrictionDurationSeconds: seconds,
});

export const SmsChallengeConfigSchema = z
  .strictObject({
    ttlSeconds: seconds,
    maxAttempts: z.int().min(1).max(1_000_000),
    cooldownSeconds: seconds,
    hourlyLimit: z.int().min(1).max(1000),
    dailyLimit: z.int().min(1).max(10_000),
    sendIpRateLimit: z.int().min(1).max(10_000),
    sendIpWindowMs: z.int().min(1000).max(86_400_000),
  })
  .superRefine(({ dailyLimit, hourlyLimit }, ctx) => {
    if (dailyLimit < hourlyLimit) {
      ctx.addIssue({ code: "custom", path: ["dailyLimit"], message: "每日上限不能低于每小时上限" });
    }
  });

export const HumanVerificationConfigSchema = z.strictObject({
  capEnabled: z.boolean(),
  imageCaptchaEnabled: z.boolean(),
  windowSeconds: z.int().min(1).max(86_400),
  loginFailureThreshold: z.int().min(1).max(100),
  lookupThreshold: z.int().min(1).max(1000),
  capChallengeCount: z.int().min(1).max(500),
  capChallengeDifficulty: z.int().min(1).max(8),
  imageCaptchaIpRateLimit: z.int().min(1).max(10_000),
});

export const SessionConfigSchema = z.strictObject({
  userSessionTtlSeconds: sessionSeconds,
  clientSessionTtlSeconds: sessionSeconds,
});

export const AccountPolicyConfigSchema = z.strictObject({
  generatedPasswordLength: z.int().min(8).max(64),
});

export const PurveyorRegistrationConfigSchema = z.strictObject({
  portalUrl: z
    .string()
    .max(512)
    .refine((value) => {
      const hasInvalidCharacter =
        /[\s\\]/u.test(value) ||
        [...value].some((character) => character.charCodeAt(0) <= 0x20 || character.charCodeAt(0) === 0x7f);
      return !hasInvalidCharacter && /^https?:\/\/[^/?#]/iu.test(value) && !!URL.parse(value)?.hostname;
    }, "请输入包含主机名的 HTTP(S) URL"),
  welcomeSignName: requiredText,
  defaultPositionCode: requiredText,
});

export const SystemConfigValueSchemaBySection = {
  login_restriction: LoginRestrictionConfigSchema,
  sms_challenge: SmsChallengeConfigSchema,
  human_verification: HumanVerificationConfigSchema,
  session: SessionConfigSchema,
  account_policy: AccountPolicyConfigSchema,
  purveyor_registration: PurveyorRegistrationConfigSchema,
} satisfies Record<SystemConfigSectionKey, z.ZodType>;

export type SystemConfigValueMap = {
  [K in SystemConfigSectionKey]: z.infer<(typeof SystemConfigValueSchemaBySection)[K]>;
};

export const SYSTEM_CONFIG_DEFAULTS: Readonly<{ [K in SystemConfigSectionKey]: Readonly<SystemConfigValueMap[K]> }> = {
  login_restriction: Object.freeze({
    failureThreshold: 5,
    failureWindowSeconds: 1800,
    restrictionDurationSeconds: 1800,
  }),
  sms_challenge: Object.freeze({
    ttlSeconds: 300,
    maxAttempts: 5,
    cooldownSeconds: 60,
    hourlyLimit: 5,
    dailyLimit: 10,
    sendIpRateLimit: 10,
    sendIpWindowMs: 60_000,
  }),
  human_verification: Object.freeze({
    capEnabled: true,
    imageCaptchaEnabled: true,
    windowSeconds: 600,
    loginFailureThreshold: 3,
    lookupThreshold: 20,
    capChallengeCount: 50,
    capChallengeDifficulty: 4,
    imageCaptchaIpRateLimit: 120,
  }),
  session: Object.freeze({
    userSessionTtlSeconds: 86_400,
    clientSessionTtlSeconds: 86_400,
  }),
  account_policy: Object.freeze({ generatedPasswordLength: 8 }),
  purveyor_registration: Object.freeze({
    portalUrl: "https://tender.shgas.com.cn/tender-portal/",
    welcomeSignName: "上海燃气有限公司",
    defaultPositionCode: "P001",
  }),
};

const valueParsers: { [K in SystemConfigSectionKey]: z.ZodType<SystemConfigValueMap[K]> } =
  SystemConfigValueSchemaBySection;

export function parseSystemConfigSectionValue<K extends SystemConfigSectionKey>(sectionKey: K, raw: unknown) {
  return valueParsers[sectionKey].parse(raw);
}

const version = z.int().positive();

function sectionRecordSchema<K extends SystemConfigSectionKey>(sectionKey: K) {
  return z.strictObject({
    sectionKey: z.literal(sectionKey),
    value: SystemConfigValueSchemaBySection[sectionKey],
    defaultValue: SystemConfigValueSchemaBySection[sectionKey],
    version,
    updateTime: z.iso.datetime().nullable(),
  });
}

function updateSectionInputSchema<K extends SystemConfigSectionKey>(sectionKey: K) {
  return z.strictObject({
    sectionKey: z.literal(sectionKey),
    expectedVersion: version,
    value: SystemConfigValueSchemaBySection[sectionKey],
  });
}

export const SystemConfigSectionRecordSchema = z.discriminatedUnion("sectionKey", [
  sectionRecordSchema("login_restriction"),
  sectionRecordSchema("sms_challenge"),
  sectionRecordSchema("human_verification"),
  sectionRecordSchema("session"),
  sectionRecordSchema("account_policy"),
  sectionRecordSchema("purveyor_registration"),
]);
export type SystemConfigSectionRecord = z.infer<typeof SystemConfigSectionRecordSchema>;

export const UpdateSystemConfigSectionInputSchema = z.discriminatedUnion("sectionKey", [
  updateSectionInputSchema("login_restriction"),
  updateSectionInputSchema("sms_challenge"),
  updateSectionInputSchema("human_verification"),
  updateSectionInputSchema("session"),
  updateSectionInputSchema("account_policy"),
  updateSectionInputSchema("purveyor_registration"),
]);
export type UpdateSystemConfigSectionInput = z.infer<typeof UpdateSystemConfigSectionInputSchema>;

export const UpdateSystemConfigSectionResultSchema = createAdminMutationResultSchema(SystemConfigSectionRecordSchema);
export type UpdateSystemConfigSectionResult = z.infer<typeof UpdateSystemConfigSectionResultSchema>;
