import { BlockList, isIP } from "node:net";
import {
  booleanString,
  httpOriginString,
  httpUrlString,
  intString,
  logFormatSchema,
  logLevelSchema,
  namespaceString,
  nodeEnvSchema,
  nonEmptyString,
  nonEmptyStringWithDefault,
  optionalHostnameString,
  optionalNonEmptyString,
  parseEnvSchema,
  portString,
  postgresUrlString,
} from "@iam/runtime/env-schema";
import { type RedisConfig, redisUrlString } from "@iam/runtime/redis/config";
import { z } from "zod";
import type { SmsChallengeConfig } from "./services/sms-challenge/sms-challenge.type";

const privateKeysJsonRule = "must be a JSON object of non-empty strings";
const activeLoginCredentialKeyRule = "must exist in IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON";
const loginCredentialNonceTtlRule =
  "in milliseconds must be strictly greater than 2 * IAM_AUTH_API_LOGIN_CREDENTIAL_MAX_SKEW_MS";
const wechatQrAgentIdRule = "WeChat QR requires a numeric AgentId";
const wechatQrCallbackRule = "WeChat QR requires the canonical HTTPS public /sso/wechat-qr/mobile/callback URL";

const smsPepperFormatRule = "must be a non-empty JSON object of key versions mapped to 32-byte hex peppers";
const smsActiveKeyRule = "must exist in IAM_AUTH_API_SMS_OTP_PEPPERS_JSON";
const smsPepperIndependenceRule = "peppers must be distinct from each other, the SMS signature key and the Cap secret";
const smsQuotaRule = "must be at least IAM_AUTH_API_SMS_OTP_HOURLY_LIMIT";
const smsKeyVersion = z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/u);
const smsPepperRecord = z.record(smsKeyVersion, z.string().regex(/^[a-fA-F0-9]{64}$/u));

const smsTrustedProxies = optionalNonEmptyString().transform((value, ctx) => {
  const proxies = new BlockList();
  for (const cidr of value?.split(",") ?? []) {
    const [address, bits, extra] = cidr.trim().split("/");
    const version = isIP(address ?? "");
    const prefix = Number(bits);
    if (
      !address ||
      !version ||
      !bits ||
      extra !== undefined ||
      !/^[0-9]+$/u.test(bits) ||
      prefix < 1 ||
      prefix > (version === 4 ? 32 : 128)
    ) {
      ctx.addIssue({ code: "custom", message: "must list comma-separated IPv4/IPv6 CIDRs with nonzero prefixes" });
      return z.NEVER;
    }
    proxies.addSubnet(address, prefix, version === 4 ? "ipv4" : "ipv6");
  }
  return proxies;
});

function smsPeppers() {
  return nonEmptyString().transform((value, ctx) => {
    try {
      const parsed = smsPepperRecord.safeParse(JSON.parse(value));
      if (parsed.success && Object.keys(parsed.data).length > 0) {
        return new Map(Object.entries(parsed.data).map(([version, pepper]) => [version, Buffer.from(pepper, "hex")]));
      }
    } catch {
      // Report only the fixed format rule below.
    }
    ctx.addIssue({ code: "custom", message: smsPepperFormatRule });
    return z.NEVER;
  });
}

function jsonRecordString() {
  return z.string().transform((value, ctx) => {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed) ||
        !Object.values(parsed).every((item) => typeof item === "string" && item.trim() !== "")
      ) {
        ctx.addIssue({ code: "custom", message: privateKeysJsonRule });
        return z.NEVER;
      }
      return parsed as Record<string, string>;
    } catch {
      ctx.addIssue({ code: "custom", message: privateKeysJsonRule });
      return z.NEVER;
    }
  });
}

const RawEnvSchema = z
  .object({
    IAM_AUTH_API_DATABASE_URL: postgresUrlString(),
    IAM_AUTH_API_PASSWORD_HASH_ROUNDS: intString({ default: 10, min: 4, max: 31 }),
    IAM_AUTH_API_SMS_SIGNATURE_KEY: nonEmptyString(),
    IAM_AUTH_API_SMS_URL: httpUrlString(),
    IAM_AUTH_API_SMS_LOGIN_TRUSTED_PROXY_CIDRS: smsTrustedProxies,
    IAM_AUTH_API_SMS_OTP_PEPPERS_JSON: smsPeppers(),
    IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION: nonEmptyStringWithDefault("v1"),
    IAM_AUTH_API_SMS_OTP_TTL_SECONDS: intString({ default: 300, min: 1, max: 86_400 }),
    IAM_AUTH_API_SMS_OTP_MAX_ATTEMPTS: intString({ default: 5, min: 1, max: 1_000_000 }),
    IAM_AUTH_API_SMS_OTP_COOLDOWN_SECONDS: intString({ default: 60, min: 1, max: 86_400 }),
    IAM_AUTH_API_SMS_OTP_HOURLY_LIMIT: intString({ default: 5, min: 1 }),
    IAM_AUTH_API_SMS_OTP_DAILY_LIMIT: intString({ default: 10, min: 1 }),
    IAM_AUTH_API_SMS_OTP_MAX_CONCURRENT_SENDS: intString({ default: 32, min: 1 }),
    IAM_AUTH_API_PORT: portString(30000),
    IAM_AUTH_API_HOSTNAME: optionalHostnameString(),
    IAM_AUTH_API_WECHAT_CORP_ID: nonEmptyString(),
    IAM_AUTH_API_WECHAT_CORP_SECRET: nonEmptyString(),
    IAM_AUTH_API_WECHAT_QR_AGENT_ID: optionalNonEmptyString(),
    IAM_AUTH_API_WECHAT_QR_CALLBACK_URL: optionalNonEmptyString(),
    NODE_ENV: nodeEnvSchema(),
    IAM_AUTH_API_REDIS_URL: redisUrlString(),
    IAM_AUTH_API_SSO_INTERNAL_ORIGIN: httpOriginString(),
    IAM_AUTH_API_SSO_EXTERNAL_ORIGIN: httpOriginString(),
    IAM_AUTH_API_CUSTOM_SSO_PROJECTION_RETRY_AFTER_SECONDS: intString({ default: 3, min: 1 }),
    IAM_AUTH_API_LOG_LEVEL: logLevelSchema(),
    IAM_AUTH_API_LOG_FORMAT: logFormatSchema(),
    IAM_AUTH_API_CAP_ENABLED: booleanString(false),
    IAM_AUTH_API_IMAGE_CAPTCHA_ENABLED: booleanString(true),
    IAM_AUTH_API_CAP_SITE_KEY: nonEmptyStringWithDefault("iam-sso"),
    IAM_AUTH_API_CAP_SECRET: nonEmptyStringWithDefault("dev-cap-secret-change-me"),
    IAM_AUTH_API_CAP_CHALLENGE_TTL_MS: intString({ default: 10 * 60 * 1000, min: 1 }),
    IAM_AUTH_API_CAP_TOKEN_TTL_SECONDS: intString({ default: 10 * 60, min: 1 }),
    IAM_AUTH_API_HUMAN_VERIFICATION_WINDOW_SECONDS: intString({ default: 10 * 60, min: 1 }),
    IAM_AUTH_API_HUMAN_VERIFICATION_LOGIN_FAILURE_THRESHOLD: intString({ default: 3, min: 1 }),
    IAM_AUTH_API_HUMAN_VERIFICATION_LOOKUP_THRESHOLD: intString({ default: 20, min: 1 }),
    IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID: nonEmptyString(),
    IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON: jsonRecordString(),
    IAM_AUTH_API_LOGIN_CREDENTIAL_MAX_SKEW_MS: intString({ default: 5 * 60 * 1000, min: 1 }),
    IAM_AUTH_API_LOGIN_CREDENTIAL_NONCE_TTL_SECONDS: intString({ default: 11 * 60, min: 1 }),
    IAM_AUTH_API_SESSION_KERNEL_NAMESPACE: namespaceString("iam:session"),
    IAM_AUTH_API_USER_SESSION_TTL_SECONDS: intString({ default: 86400, min: 1 }),
    IAM_AUTH_API_CLIENT_SESSION_TTL_SECONDS: intString({ default: 86400, min: 1 }),
    IAM_AUTH_API_OIDC_NAMESPACE: namespaceString("iam:oidc"),
  })
  .superRefine((raw, ctx) => {
    const peppers = raw.IAM_AUTH_API_SMS_OTP_PEPPERS_JSON;
    if (!peppers.has(raw.IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION)) {
      ctx.addIssue({
        code: "custom",
        path: ["IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION"],
        message: smsActiveKeyRule,
      });
    }
    const encodedPeppers = Array.from(peppers.values(), (pepper) => pepper.toString("hex"));
    const otherSecrets = [raw.IAM_AUTH_API_SMS_SIGNATURE_KEY, raw.IAM_AUTH_API_CAP_SECRET];
    if (
      new Set(encodedPeppers).size !== peppers.size ||
      otherSecrets.some(
        (secret) =>
          encodedPeppers.includes(secret.toLowerCase()) || encodedPeppers.includes(Buffer.from(secret).toString("hex")),
      )
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["IAM_AUTH_API_SMS_OTP_PEPPERS_JSON"],
        message: smsPepperIndependenceRule,
      });
    }
    if (raw.IAM_AUTH_API_SMS_OTP_DAILY_LIMIT < raw.IAM_AUTH_API_SMS_OTP_HOURLY_LIMIT) {
      ctx.addIssue({
        code: "custom",
        path: ["IAM_AUTH_API_SMS_OTP_DAILY_LIMIT"],
        message: smsQuotaRule,
      });
    }
    if (
      raw.IAM_AUTH_API_LOGIN_CREDENTIAL_NONCE_TTL_SECONDS * 1000 <=
      2 * raw.IAM_AUTH_API_LOGIN_CREDENTIAL_MAX_SKEW_MS
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["IAM_AUTH_API_LOGIN_CREDENTIAL_NONCE_TTL_SECONDS"],
        message: loginCredentialNonceTtlRule,
      });
    }
    const agentId = raw.IAM_AUTH_API_WECHAT_QR_AGENT_ID;
    const callback = raw.IAM_AUTH_API_WECHAT_QR_CALLBACK_URL;
    if (agentId || callback) {
      if (!agentId || !/^\d+$/u.test(agentId)) {
        ctx.addIssue({
          code: "custom",
          path: ["IAM_AUTH_API_WECHAT_QR_AGENT_ID"],
          message: wechatQrAgentIdRule,
        });
      }
      const url = callback ? URL.parse(callback) : null;
      const externalOrigin = URL.parse(raw.IAM_AUTH_API_SSO_EXTERNAL_ORIGIN);
      const internalOrigin = URL.parse(raw.IAM_AUTH_API_SSO_INTERNAL_ORIGIN);
      if (
        url?.protocol !== "https:" ||
        (externalOrigin && url.hostname !== externalOrigin.hostname) ||
        url.hostname === internalOrigin?.hostname ||
        url.pathname !== "/sso/wechat-qr/mobile/callback" ||
        url.search ||
        url.hash ||
        url.username ||
        url.password ||
        url.href !== callback
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["IAM_AUTH_API_WECHAT_QR_CALLBACK_URL"],
          message: wechatQrCallbackRule,
        });
      }
    }
    if (
      raw.IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON[raw.IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID] === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID"],
        message: activeLoginCredentialKeyRule,
      });
    }
  });

type RawEnv = z.infer<typeof RawEnvSchema>;

export interface Env extends Record<string, unknown> {
  databaseUrl: string;
  passwordHashRounds: number;
  port: number;
  hostname?: string;
  nodeEnv: string;
  redis: RedisConfig;
  log: {
    level: string;
    format: "auto" | "json" | "pretty";
  };
  cap: {
    enabled: boolean;
    siteKey: string;
    secret: string;
    challengeTtlMs: number;
    tokenTtlSeconds: number;
  };
  humanVerification: {
    imageCaptchaEnabled: boolean;
    windowSeconds: number;
    loginFailureThreshold: number;
    lookupThreshold: number;
  };
  loginCredential: {
    activeKid: string;
    privateKeysByKid: Record<string, string>;
    maxSkewMs: number;
    nonceTtlSeconds: number;
  };
  sessionKernel: {
    namespace: string;
    userSessionTtlSeconds: number;
    clientSessionTtlSeconds: number;
  };
  oidc: {
    namespace: string;
  };
  smsChallenge: SmsChallengeConfig;
  smsLoginTrustedProxies: BlockList;
  integrations: {
    sms: {
      url: string;
      signatureKey: string;
    };
    wechat: {
      corpId: string;
      corpSecret: string;
      qr?: { agentId: string; callbackUrl: string };
    };
  };
  sso: {
    internalOrigin: string;
    externalOrigin: string;

    projectionRetryAfterSeconds: number;
  };
}

function toApiEnv(raw: RawEnv): Env {
  return {
    databaseUrl: raw.IAM_AUTH_API_DATABASE_URL,
    passwordHashRounds: raw.IAM_AUTH_API_PASSWORD_HASH_ROUNDS,
    port: raw.IAM_AUTH_API_PORT,
    hostname: raw.IAM_AUTH_API_HOSTNAME,
    nodeEnv: raw.NODE_ENV,
    redis: raw.IAM_AUTH_API_REDIS_URL,
    log: {
      level: raw.IAM_AUTH_API_LOG_LEVEL,
      format: raw.IAM_AUTH_API_LOG_FORMAT,
    },
    cap: {
      enabled: raw.IAM_AUTH_API_CAP_ENABLED,
      siteKey: raw.IAM_AUTH_API_CAP_SITE_KEY,
      secret: raw.IAM_AUTH_API_CAP_SECRET,
      challengeTtlMs: raw.IAM_AUTH_API_CAP_CHALLENGE_TTL_MS,
      tokenTtlSeconds: raw.IAM_AUTH_API_CAP_TOKEN_TTL_SECONDS,
    },
    humanVerification: {
      imageCaptchaEnabled: raw.IAM_AUTH_API_IMAGE_CAPTCHA_ENABLED,
      windowSeconds: raw.IAM_AUTH_API_HUMAN_VERIFICATION_WINDOW_SECONDS,
      loginFailureThreshold: raw.IAM_AUTH_API_HUMAN_VERIFICATION_LOGIN_FAILURE_THRESHOLD,
      lookupThreshold: raw.IAM_AUTH_API_HUMAN_VERIFICATION_LOOKUP_THRESHOLD,
    },
    loginCredential: {
      activeKid: raw.IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID,
      privateKeysByKid: raw.IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON,
      maxSkewMs: raw.IAM_AUTH_API_LOGIN_CREDENTIAL_MAX_SKEW_MS,
      nonceTtlSeconds: raw.IAM_AUTH_API_LOGIN_CREDENTIAL_NONCE_TTL_SECONDS,
    },
    sessionKernel: {
      namespace: raw.IAM_AUTH_API_SESSION_KERNEL_NAMESPACE,
      userSessionTtlSeconds: raw.IAM_AUTH_API_USER_SESSION_TTL_SECONDS,
      clientSessionTtlSeconds: raw.IAM_AUTH_API_CLIENT_SESSION_TTL_SECONDS,
    },
    oidc: {
      namespace: raw.IAM_AUTH_API_OIDC_NAMESPACE,
    },
    smsLoginTrustedProxies: raw.IAM_AUTH_API_SMS_LOGIN_TRUSTED_PROXY_CIDRS,
    smsChallenge: {
      ttlSeconds: raw.IAM_AUTH_API_SMS_OTP_TTL_SECONDS,
      maxAttempts: raw.IAM_AUTH_API_SMS_OTP_MAX_ATTEMPTS,
      cooldownSeconds: raw.IAM_AUTH_API_SMS_OTP_COOLDOWN_SECONDS,
      hourlyLimit: raw.IAM_AUTH_API_SMS_OTP_HOURLY_LIMIT,
      dailyLimit: raw.IAM_AUTH_API_SMS_OTP_DAILY_LIMIT,
      maxConcurrentSends: raw.IAM_AUTH_API_SMS_OTP_MAX_CONCURRENT_SENDS,
      activeKeyVersion: raw.IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION,
      peppersByVersion: raw.IAM_AUTH_API_SMS_OTP_PEPPERS_JSON,
    },
    integrations: {
      sms: {
        url: raw.IAM_AUTH_API_SMS_URL,
        signatureKey: raw.IAM_AUTH_API_SMS_SIGNATURE_KEY,
      },
      wechat: {
        corpId: raw.IAM_AUTH_API_WECHAT_CORP_ID,
        corpSecret: raw.IAM_AUTH_API_WECHAT_CORP_SECRET,
        qr:
          raw.IAM_AUTH_API_WECHAT_QR_AGENT_ID && raw.IAM_AUTH_API_WECHAT_QR_CALLBACK_URL
            ? { agentId: raw.IAM_AUTH_API_WECHAT_QR_AGENT_ID, callbackUrl: raw.IAM_AUTH_API_WECHAT_QR_CALLBACK_URL }
            : undefined,
      },
    },
    sso: {
      internalOrigin: raw.IAM_AUTH_API_SSO_INTERNAL_ORIGIN,
      externalOrigin: raw.IAM_AUTH_API_SSO_EXTERNAL_ORIGIN,

      projectionRetryAfterSeconds: raw.IAM_AUTH_API_CUSTOM_SSO_PROJECTION_RETRY_AFTER_SECONDS,
    },
  };
}

export function parseAuthApiEnv(source: NodeJS.ProcessEnv): Env {
  return toApiEnv(
    parseEnvSchema(RawEnvSchema, source, {
      label: "Auth API",
      ruleDescriptions: [
        privateKeysJsonRule,
        smsPepperFormatRule,
        smsActiveKeyRule,
        smsPepperIndependenceRule,
        smsQuotaRule,
        activeLoginCredentialKeyRule,
        loginCredentialNonceTtlRule,
        wechatQrAgentIdRule,
        wechatQrCallbackRule,
      ],
    }),
  );
}
