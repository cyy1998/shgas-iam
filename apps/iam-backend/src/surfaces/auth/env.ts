import type { SmsChallengeConfig } from "@backend/identity/authentication/sms-challenge";
import type { HttpServerConfig } from "@backend/platform/http/server-lifecycle";
import {
  backendEnvFields,
  booleanString,
  type DatabasePoolConfig,
  httpOriginString,
  httpUrlString,
  intString,
  namespaceString,
  nonEmptyString,
  nonEmptyStringWithDefault,
  optionalBooleanString,
  optionalHostnameString,
  optionalHttpUrlString,
  optionalNonEmptyString,
  parseEnvSchema,
  portString,
} from "@backend/platform/runtime/env-schema";
import type { RedisClientConfig } from "@backend/platform/runtime/redis/connection";
import { z } from "zod";

const privateKeysJsonRule = "must be a JSON object of non-empty strings";
const activeLoginCredentialKeyRule = "must exist in IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON";
const loginCredentialNonceTtlRule =
  "in milliseconds must be strictly greater than 2 * IAM_AUTH_API_LOGIN_CREDENTIAL_MAX_SKEW_MS";
const wechatQrMobileOriginRule = "WeChat QR requires a canonical HTTPS mobile origin";
const wechatQrAgentIdRule = "WeChat QR requires a numeric AgentId";
const wechatQrCallbackRule =
  "WeChat QR requires the canonical HTTPS /sso/wechat-qr/mobile/callback URL on the SSO hostname";

const smsPepperFormatRule = "must be a non-empty JSON object of key versions mapped to 32-byte hex peppers";
const smsActiveKeyRule = "must exist in IAM_AUTH_API_SMS_OTP_PEPPERS_JSON";
const smsPepperIndependenceRule = "peppers must be distinct from each other, the SMS signature key and the Cap secret";
const smsQuotaRule = "must be at least IAM_AUTH_API_SMS_OTP_HOURLY_LIMIT";
const developmentCapSecret = "dev-cap-secret-change-me";
const productionCapSecretRule =
  "is required and must not use the development default when CAP is enabled in production";
const smsKeyVersion = z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/u);
const smsPepperRecord = z.record(smsKeyVersion, z.string().regex(/^[a-fA-F0-9]{64}$/u));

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

const trustedProxyCidr = z
  .union([z.cidrv4(), z.cidrv6()])
  .refine((cidr) => Number(cidr.slice(cidr.lastIndexOf("/") + 1)) > 0, "must not trust all addresses");

const RawEnvSchema = z
  .object({
    IAM_AUTH_API_DATABASE_URL: backendEnvFields.databaseUrl,
    IAM_AUTH_API_DB_POOL_MAX: backendEnvFields.dbPoolMax,
    IAM_AUTH_API_DB_IDLE_TIMEOUT_SECONDS: backendEnvFields.dbIdleTimeoutSeconds,
    IAM_AUTH_API_DB_CONNECT_TIMEOUT_SECONDS: backendEnvFields.dbConnectTimeoutSeconds,
    IAM_AUTH_API_DB_STATEMENT_TIMEOUT_MS: backendEnvFields.dbStatementTimeoutMs,
    IAM_AUTH_API_PASSWORD_HASH_ROUNDS: backendEnvFields.passwordHashRounds,
    IAM_AUTH_API_SMS_SIGNATURE_KEY: nonEmptyString(),
    IAM_AUTH_API_SMS_URL: httpUrlString(),
    IAM_AUTH_API_SMS_ORIGIN: nonEmptyStringWithDefault("SHGAS"),
    IAM_AUTH_API_SMS_TIMEOUT_MS: intString({ default: 10_000, min: 1 }),
    IAM_AUTH_API_SMS_SUCCESS_CODE: nonEmptyStringWithDefault("0000"),
    IAM_AUTH_API_SMS_OTP_PEPPERS_JSON: smsPeppers(),
    IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION: nonEmptyStringWithDefault("v1"),
    IAM_AUTH_API_SMS_OTP_TTL_SECONDS: intString({ default: 300, min: 1, max: 86_400 }),
    IAM_AUTH_API_SMS_OTP_MAX_ATTEMPTS: intString({ default: 5, min: 1, max: 1_000_000 }),
    IAM_AUTH_API_SMS_OTP_COOLDOWN_SECONDS: intString({ default: 60, min: 1, max: 86_400 }),
    IAM_AUTH_API_SMS_OTP_HOURLY_LIMIT: intString({ default: 5, min: 1 }),
    IAM_AUTH_API_SMS_OTP_DAILY_LIMIT: intString({ default: 10, min: 1 }),
    IAM_AUTH_API_SMS_OTP_MAX_CONCURRENT_SENDS: intString({ default: 32, min: 1 }),
    IAM_AUTH_API_PORT: portString(30000),
    IAM_AUTH_API_HTTP_DRAIN_TIMEOUT_MS: backendEnvFields.httpDrainTimeoutMs,
    IAM_AUTH_API_HTTP_IDLE_TIMEOUT_SECONDS: backendEnvFields.httpIdleTimeoutSeconds,
    IAM_AUTH_API_HTTP_MAX_REQUEST_BODY_BYTES: backendEnvFields.httpMaxRequestBodyBytes,
    IAM_AUTH_API_HOSTNAME: optionalHostnameString(),
    IAM_AUTH_API_TRUSTED_PROXY_CIDRS: optionalNonEmptyString()
      .transform((value) => value?.split(",").map((cidr) => cidr.trim()) ?? [])
      .pipe(z.array(trustedProxyCidr)),
    IAM_AUTH_API_WECHAT_CORP_ID: nonEmptyString(),
    IAM_AUTH_API_WECHAT_CORP_SECRET: nonEmptyString(),
    IAM_AUTH_API_WECHAT_API_BASE_URL: optionalHttpUrlString().transform((url) => url ?? "https://qyapi.weixin.qq.com"),
    IAM_AUTH_API_WECHAT_OAUTH_AUTHORIZE_URL: optionalHttpUrlString().transform(
      (url) => url ?? "https://open.weixin.qq.com/connect/oauth2/authorize",
    ),
    IAM_AUTH_API_WECHAT_REQUEST_TIMEOUT_MS: intString({ default: 8_000, min: 1 }),
    IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN: z
      .string()
      .optional()
      .refine((rawValue) => {
        if (!rawValue?.trim()) return true;
        const url = URL.parse(rawValue);
        return url?.protocol === "https:" && url.origin === rawValue;
      }, wechatQrMobileOriginRule)
      .pipe(optionalNonEmptyString()),
    IAM_AUTH_API_WECHAT_QR_AGENT_ID: optionalNonEmptyString(),
    IAM_AUTH_API_WECHAT_QR_CALLBACK_URL: optionalNonEmptyString(),
    NODE_ENV: backendEnvFields.nodeEnv,
    IAM_AUTH_API_REDIS_URL: backendEnvFields.redisUrl,
    IAM_AUTH_API_REDIS_COMMAND_TIMEOUT_MS: backendEnvFields.redisCommandTimeoutMs,
    IAM_AUTH_API_REDIS_MAX_RETRIES_PER_REQUEST: backendEnvFields.redisMaxRetriesPerRequest,
    IAM_AUTH_API_CLIENT_CACHE_TTL_SECONDS: backendEnvFields.clientCacheTtlSeconds,
    IAM_AUTH_API_SUBJECT_ACCESS_CACHE_TTL_SECONDS: backendEnvFields.subjectAccessCacheTtlSeconds,
    IAM_AUTH_API_SSO_ORIGIN: httpOriginString(),
    IAM_AUTH_API_BRAND_NAME: nonEmptyStringWithDefault("上海燃气 IAM"),
    IAM_AUTH_API_COOKIE_SECURE: optionalBooleanString(),
    IAM_AUTH_API_CUSTOM_SSO_PROJECTION_RETRY_AFTER_SECONDS: intString({ default: 3, min: 1 }),
    IAM_AUTH_API_LOG_LEVEL: backendEnvFields.logLevel,
    IAM_AUTH_API_LOG_FORMAT: backendEnvFields.logFormat,
    IAM_AUTH_API_LOG_EXTRA_REDACT_PATHS: backendEnvFields.logExtraRedactPaths,
    IAM_AUTH_API_CAP_ENABLED: booleanString(false),
    IAM_AUTH_API_IMAGE_CAPTCHA_ENABLED: booleanString(true),
    IAM_AUTH_API_CAP_SITE_KEY: nonEmptyStringWithDefault("iam-sso"),
    IAM_AUTH_API_CAP_SECRET: optionalNonEmptyString(),
    IAM_AUTH_API_CAP_CHALLENGE_TTL_MS: intString({ default: 10 * 60 * 1000, min: 1 }),
    IAM_AUTH_API_LOGIN_FAILURE_THRESHOLD: intString({ default: 5, min: 1 }),
    IAM_AUTH_API_LOGIN_FAILURE_WINDOW_SECONDS: intString({ default: 1_800, min: 1 }),
    IAM_AUTH_API_LOGIN_RESTRICTION_DURATION_SECONDS: intString({ default: 1_800, min: 1 }),
    IAM_AUTH_API_IMAGE_CAPTCHA_CHALLENGE_TTL_MS: intString({ default: 120_000, min: 1_000 }),
    IAM_AUTH_API_IMAGE_CAPTCHA_TICKET_TTL_MS: intString({ default: 300_000, min: 1_000 }),
    IAM_AUTH_API_IMAGE_CAPTCHA_PROOF_TTL_MS: intString({ default: 60_000, min: 1_000 }),
    IAM_AUTH_API_IMAGE_CAPTCHA_IP_RATE_LIMIT: intString({ default: 120, min: 1 }),
    IAM_AUTH_API_CAP_CHALLENGE_COUNT: intString({ default: 50, min: 1 }),
    IAM_AUTH_API_CAP_CHALLENGE_DIFFICULTY: intString({ default: 4, min: 1, max: 8 }),
    IAM_AUTH_API_SMS_SEND_IP_RATE_LIMIT: intString({ default: 10, min: 1 }),
    IAM_AUTH_API_SMS_SEND_IP_WINDOW_MS: intString({ default: 60_000, min: 1_000 }),
    IAM_AUTH_API_OA_LOGIN_MAX_SKEW_MS: intString({ default: 300_000, min: 1 }),
    IAM_AUTH_API_WECHAT_QR_TTL_SECONDS: intString({ default: 300, min: 1 }),
    IAM_AUTH_API_CAP_TOKEN_TTL_SECONDS: intString({ default: 10 * 60, min: 1 }),
    IAM_AUTH_API_HUMAN_VERIFICATION_WINDOW_SECONDS: intString({ default: 10 * 60, min: 1 }),
    IAM_AUTH_API_HUMAN_VERIFICATION_LOGIN_FAILURE_THRESHOLD: intString({ default: 3, min: 1 }),
    IAM_AUTH_API_HUMAN_VERIFICATION_LOOKUP_THRESHOLD: intString({ default: 20, min: 1 }),
    IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID: nonEmptyString(),
    IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON: jsonRecordString(),
    IAM_AUTH_API_LOGIN_CREDENTIAL_MAX_SKEW_MS: intString({ default: 5 * 60 * 1000, min: 1 }),
    IAM_AUTH_API_LOGIN_CREDENTIAL_NONCE_TTL_SECONDS: intString({ default: 11 * 60, min: 1 }),
    IAM_AUTH_API_SESSION_KERNEL_NAMESPACE: backendEnvFields.sessionKernelNamespace,
    IAM_AUTH_API_USER_SESSION_TTL_SECONDS: backendEnvFields.sessionTtlSeconds,
    IAM_AUTH_API_CLIENT_SESSION_TTL_SECONDS: backendEnvFields.sessionTtlSeconds,
    IAM_AUTH_API_OIDC_NAMESPACE: namespaceString("iam:oidc"),
  })
  .superRefine((raw, ctx) => {
    const capSecret = raw.IAM_AUTH_API_CAP_SECRET ?? developmentCapSecret;
    if (raw.NODE_ENV === "production" && raw.IAM_AUTH_API_CAP_ENABLED && capSecret === developmentCapSecret) {
      ctx.addIssue({ code: "custom", path: ["IAM_AUTH_API_CAP_SECRET"], message: productionCapSecretRule });
    }
    const peppers = raw.IAM_AUTH_API_SMS_OTP_PEPPERS_JSON;
    if (!peppers.has(raw.IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION)) {
      ctx.addIssue({
        code: "custom",
        path: ["IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION"],
        message: smsActiveKeyRule,
      });
    }
    const encodedPeppers = Array.from(peppers.values(), (pepper) => pepper.toString("hex"));
    const otherSecrets = [raw.IAM_AUTH_API_SMS_SIGNATURE_KEY, capSecret];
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
      const selfOrigin = URL.parse(raw.IAM_AUTH_API_SSO_ORIGIN);
      if (
        url?.protocol !== "https:" ||
        (selfOrigin && url.hostname !== selfOrigin.hostname) ||
        url.href !== `${url.origin}/sso/wechat-qr/mobile/callback` ||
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
  dbPool: DatabasePoolConfig;
  http: HttpServerConfig;
  clientCacheTtlSeconds: number;
  subjectAccessCacheTtlSeconds: number;
  passwordHashRounds: number;
  port: number;
  hostname?: string;
  trustedProxyCidrs: readonly string[];
  nodeEnv: string;
  redis: RedisClientConfig;
  log: {
    level: string;
    format: "auto" | "json" | "pretty";
    extraRedactPaths?: string[];
  };
  cap: {
    enabled: boolean;
    siteKey: string;
    secret: string;
    challengeTtlMs: number;
    challengeCount: number;
    challengeDifficulty: number;
    tokenTtlSeconds: number;
  };
  loginRestriction: { failureThreshold: number; failureWindowSeconds: number; restrictionDurationSeconds: number };
  imageCaptcha: { challengeTtlMs: number; ticketTtlMs: number; proofTtlMs: number; ipRateLimit: number };
  smsSendRateLimit: { limit: number; windowMs: number };
  oaLoginMaxSkewMs: number;
  wechatQrTtlSeconds: number;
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
  integrations: {
    sms: {
      url: string;
      signatureKey: string;
      origin: string;
      timeoutMs: number;
      successCode: string;
    };
    wechat: {
      corpId: string;
      corpSecret: string;
      apiBaseUrl: string;
      oauthAuthorizeUrl: string;
      timeoutMs: number;
      qr: {
        desktop: { mobileOrigin: string } | null;
        mobile: { agentId: string; callbackUrl: string } | null;
      };
    };
  };
  sso: {
    origin: string;
    brandName: string;
    cookieSecure: boolean;
    projectionRetryAfterSeconds: number;
  };
}

function toApiEnv(raw: RawEnv): Env {
  const {
    IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN: mobileOrigin,
    IAM_AUTH_API_WECHAT_QR_AGENT_ID: agentId,
    IAM_AUTH_API_WECHAT_QR_CALLBACK_URL: callbackUrl,
  } = raw;
  return {
    databaseUrl: raw.IAM_AUTH_API_DATABASE_URL,
    dbPool: {
      max: raw.IAM_AUTH_API_DB_POOL_MAX,
      idleTimeoutSeconds: raw.IAM_AUTH_API_DB_IDLE_TIMEOUT_SECONDS,
      connectTimeoutSeconds: raw.IAM_AUTH_API_DB_CONNECT_TIMEOUT_SECONDS,
      statementTimeoutMs: raw.IAM_AUTH_API_DB_STATEMENT_TIMEOUT_MS,
    },
    passwordHashRounds: raw.IAM_AUTH_API_PASSWORD_HASH_ROUNDS,
    port: raw.IAM_AUTH_API_PORT,
    http: {
      drainTimeoutMs: raw.IAM_AUTH_API_HTTP_DRAIN_TIMEOUT_MS,
      idleTimeoutSeconds: raw.IAM_AUTH_API_HTTP_IDLE_TIMEOUT_SECONDS,
      maxRequestBodyBytes: raw.IAM_AUTH_API_HTTP_MAX_REQUEST_BODY_BYTES,
    },
    hostname: raw.IAM_AUTH_API_HOSTNAME,
    trustedProxyCidrs: raw.IAM_AUTH_API_TRUSTED_PROXY_CIDRS,
    nodeEnv: raw.NODE_ENV,
    redis: {
      ...raw.IAM_AUTH_API_REDIS_URL,
      commandTimeout: raw.IAM_AUTH_API_REDIS_COMMAND_TIMEOUT_MS,
      maxRetriesPerRequest: raw.IAM_AUTH_API_REDIS_MAX_RETRIES_PER_REQUEST,
    },
    clientCacheTtlSeconds: raw.IAM_AUTH_API_CLIENT_CACHE_TTL_SECONDS,
    subjectAccessCacheTtlSeconds: raw.IAM_AUTH_API_SUBJECT_ACCESS_CACHE_TTL_SECONDS,
    log: {
      level: raw.IAM_AUTH_API_LOG_LEVEL,
      format: raw.IAM_AUTH_API_LOG_FORMAT,
      extraRedactPaths: raw.IAM_AUTH_API_LOG_EXTRA_REDACT_PATHS,
    },
    cap: {
      enabled: raw.IAM_AUTH_API_CAP_ENABLED,
      siteKey: raw.IAM_AUTH_API_CAP_SITE_KEY,
      secret: raw.IAM_AUTH_API_CAP_SECRET ?? developmentCapSecret,
      challengeTtlMs: raw.IAM_AUTH_API_CAP_CHALLENGE_TTL_MS,
      challengeCount: raw.IAM_AUTH_API_CAP_CHALLENGE_COUNT,
      challengeDifficulty: raw.IAM_AUTH_API_CAP_CHALLENGE_DIFFICULTY,
      tokenTtlSeconds: raw.IAM_AUTH_API_CAP_TOKEN_TTL_SECONDS,
    },
    loginRestriction: {
      failureThreshold: raw.IAM_AUTH_API_LOGIN_FAILURE_THRESHOLD,
      failureWindowSeconds: raw.IAM_AUTH_API_LOGIN_FAILURE_WINDOW_SECONDS,
      restrictionDurationSeconds: raw.IAM_AUTH_API_LOGIN_RESTRICTION_DURATION_SECONDS,
    },
    imageCaptcha: {
      challengeTtlMs: raw.IAM_AUTH_API_IMAGE_CAPTCHA_CHALLENGE_TTL_MS,
      ticketTtlMs: raw.IAM_AUTH_API_IMAGE_CAPTCHA_TICKET_TTL_MS,
      proofTtlMs: raw.IAM_AUTH_API_IMAGE_CAPTCHA_PROOF_TTL_MS,
      ipRateLimit: raw.IAM_AUTH_API_IMAGE_CAPTCHA_IP_RATE_LIMIT,
    },
    smsSendRateLimit: {
      limit: raw.IAM_AUTH_API_SMS_SEND_IP_RATE_LIMIT,
      windowMs: raw.IAM_AUTH_API_SMS_SEND_IP_WINDOW_MS,
    },
    oaLoginMaxSkewMs: raw.IAM_AUTH_API_OA_LOGIN_MAX_SKEW_MS,
    wechatQrTtlSeconds: raw.IAM_AUTH_API_WECHAT_QR_TTL_SECONDS,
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
        origin: raw.IAM_AUTH_API_SMS_ORIGIN,
        timeoutMs: raw.IAM_AUTH_API_SMS_TIMEOUT_MS,
        successCode: raw.IAM_AUTH_API_SMS_SUCCESS_CODE,
      },
      wechat: {
        corpId: raw.IAM_AUTH_API_WECHAT_CORP_ID,
        corpSecret: raw.IAM_AUTH_API_WECHAT_CORP_SECRET,
        apiBaseUrl: raw.IAM_AUTH_API_WECHAT_API_BASE_URL,
        oauthAuthorizeUrl: raw.IAM_AUTH_API_WECHAT_OAUTH_AUTHORIZE_URL,
        timeoutMs: raw.IAM_AUTH_API_WECHAT_REQUEST_TIMEOUT_MS,
        qr: {
          desktop: mobileOrigin ? { mobileOrigin } : null,
          mobile: agentId && callbackUrl ? { agentId, callbackUrl } : null,
        },
      },
    },
    sso: {
      origin: raw.IAM_AUTH_API_SSO_ORIGIN,
      brandName: raw.IAM_AUTH_API_BRAND_NAME,
      cookieSecure: raw.IAM_AUTH_API_COOKIE_SECURE ?? raw.IAM_AUTH_API_SSO_ORIGIN.startsWith("https:"),
      projectionRetryAfterSeconds: raw.IAM_AUTH_API_CUSTOM_SSO_PROJECTION_RETRY_AFTER_SECONDS,
    },
  };
}

export function parseAuthApiEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return toApiEnv(
    parseEnvSchema(RawEnvSchema, source, {
      label: "Auth API",
      ruleDescriptions: [
        privateKeysJsonRule,
        smsPepperFormatRule,
        smsActiveKeyRule,
        smsPepperIndependenceRule,
        smsQuotaRule,
        productionCapSecretRule,
        activeLoginCredentialKeyRule,
        loginCredentialNonceTtlRule,
        wechatQrMobileOriginRule,
        wechatQrAgentIdRule,
        wechatQrCallbackRule,
      ],
    }),
  );
}
