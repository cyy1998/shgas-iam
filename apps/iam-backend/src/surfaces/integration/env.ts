import {
  backendEnvFields,
  intString,
  nonEmptyStringWithDefault,
  optionalHostnameString,
  optionalHttpUrlString,
  optionalNonEmptyString,
  parseEnvSchema,
  portString,
} from "@backend/platform/runtime/env-schema";
import { z } from "zod";

const productionSmsRule = "Required for production welcome SMS";

const RawEnvSchema = z
  .object({
    NODE_ENV: backendEnvFields.nodeEnv,
    IAM_INTEGRATION_API_PORT: portString(30005),
    IAM_INTEGRATION_API_HOSTNAME: optionalHostnameString(),
    IAM_INTEGRATION_API_RETRY_AFTER_SECONDS: intString({ default: 3, min: 1 }),
    IAM_INTEGRATION_API_DATABASE_URL: backendEnvFields.databaseUrl,
    IAM_INTEGRATION_API_REDIS_URL: backendEnvFields.redisUrl,
    IAM_INTEGRATION_API_LOG_LEVEL: backendEnvFields.logLevel,
    IAM_INTEGRATION_API_LOG_FORMAT: backendEnvFields.logFormat,
    IAM_INTEGRATION_API_SESSION_KERNEL_NAMESPACE: backendEnvFields.sessionKernelNamespace,
    IAM_INTEGRATION_API_USER_SESSION_TTL_SECONDS: backendEnvFields.sessionTtlSeconds,
    IAM_INTEGRATION_API_CLIENT_SESSION_TTL_SECONDS: backendEnvFields.sessionTtlSeconds,
    IAM_INTEGRATION_API_SMS_URL: optionalHttpUrlString(),
    IAM_INTEGRATION_API_SMS_SIGNATURE_KEY: optionalNonEmptyString(),
    IAM_INTEGRATION_API_SMS_ORIGIN: nonEmptyStringWithDefault("SHGAS"),
    IAM_INTEGRATION_API_SMS_TIMEOUT_MS: intString({ default: 10_000, min: 1 }),
    IAM_INTEGRATION_API_PURVEYOR_PORTAL_URL: optionalHttpUrlString().transform(
      (url) => url ?? "https://tender.shgas.com.cn/tender-portal/",
    ),
    IAM_INTEGRATION_API_PURVEYOR_WELCOME_SIGN_NAME: nonEmptyStringWithDefault("上海燃气有限公司"),
    IAM_INTEGRATION_API_PURVEYOR_DEFAULT_POSITION_CODE: nonEmptyStringWithDefault("P001"),
  })
  .superRefine((raw, ctx) => {
    if (raw.NODE_ENV === "production") {
      for (const name of ["IAM_INTEGRATION_API_SMS_URL", "IAM_INTEGRATION_API_SMS_SIGNATURE_KEY"] as const) {
        if (!raw[name]) ctx.addIssue({ code: "custom", path: [name], message: productionSmsRule });
      }
    }
  });

export function parseIntegrationApiEnv(source: NodeJS.ProcessEnv = process.env) {
  const raw = parseEnvSchema(RawEnvSchema, source, {
    label: "Integration API",
    ruleDescriptions: [productionSmsRule],
  });
  const smsUrl = raw.IAM_INTEGRATION_API_SMS_URL;
  const signatureKey = raw.IAM_INTEGRATION_API_SMS_SIGNATURE_KEY;
  return {
    nodeEnv: raw.NODE_ENV,
    port: raw.IAM_INTEGRATION_API_PORT,
    hostname: raw.IAM_INTEGRATION_API_HOSTNAME,
    http: { retryAfterSeconds: raw.IAM_INTEGRATION_API_RETRY_AFTER_SECONDS },
    databaseUrl: raw.IAM_INTEGRATION_API_DATABASE_URL,
    redis: raw.IAM_INTEGRATION_API_REDIS_URL,
    log: { level: raw.IAM_INTEGRATION_API_LOG_LEVEL, format: raw.IAM_INTEGRATION_API_LOG_FORMAT },
    sessionKernel: {
      namespace: raw.IAM_INTEGRATION_API_SESSION_KERNEL_NAMESPACE,
      userSessionTtlSeconds: raw.IAM_INTEGRATION_API_USER_SESSION_TTL_SECONDS,
      clientSessionTtlSeconds: raw.IAM_INTEGRATION_API_CLIENT_SESSION_TTL_SECONDS,
    },
    sms:
      raw.NODE_ENV === "production" && smsUrl && signatureKey
        ? {
            smsUrl,
            signatureKey,
            origin: raw.IAM_INTEGRATION_API_SMS_ORIGIN,
            timeoutMs: raw.IAM_INTEGRATION_API_SMS_TIMEOUT_MS,
          }
        : undefined,
    purveyor: {
      portalUrl: raw.IAM_INTEGRATION_API_PURVEYOR_PORTAL_URL,
      welcomeSignName: raw.IAM_INTEGRATION_API_PURVEYOR_WELCOME_SIGN_NAME,
      defaultPositionCode: raw.IAM_INTEGRATION_API_PURVEYOR_DEFAULT_POSITION_CODE,
    },
  };
}

export type Env = ReturnType<typeof parseIntegrationApiEnv>;
