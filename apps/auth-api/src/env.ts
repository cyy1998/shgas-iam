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

const privateKeysJsonRule = "must be a JSON object of non-empty strings";
const activeLoginCredentialKeyRule = "must exist in IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON";
const loginCredentialNonceTtlRule =
  "in milliseconds must be strictly greater than 2 * IAM_AUTH_API_LOGIN_CREDENTIAL_MAX_SKEW_MS";
const wechatQrAgentIdRule = "WeChat QR requires a numeric AgentId";
const wechatQrCallbackRule = "WeChat QR requires the canonical HTTPS public /sso/wechat-qr/mobile/callback URL";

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
    IAM_AUTH_API_PORT: portString(30000),
    IAM_AUTH_API_HOSTNAME: optionalHostnameString(),
    IAM_AUTH_API_WECHAT_CORP_ID: nonEmptyString(),
    IAM_AUTH_API_WECHAT_CORP_SECRET: nonEmptyString(),
    IAM_AUTH_API_WECHAT_QR_AGENT_ID: optionalNonEmptyString(),
    IAM_AUTH_API_WECHAT_QR_CALLBACK_URL: optionalNonEmptyString(),
    IAM_AUTH_API_MAGIC_CODE: nonEmptyString(),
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
  auth: {
    magicCode: string;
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
    auth: {
      magicCode: raw.IAM_AUTH_API_MAGIC_CODE,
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
        activeLoginCredentialKeyRule,
        loginCredentialNonceTtlRule,
        wechatQrAgentIdRule,
        wechatQrCallbackRule,
      ],
    }),
  );
}
