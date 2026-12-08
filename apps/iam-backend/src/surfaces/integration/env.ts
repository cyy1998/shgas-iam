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
import { INTERNAL_QUERY_POOL_MAX, INTERNAL_STATEMENT_TIMEOUT_MS } from "./database-pool-limits";
import { INTERNAL_HANDLER_TIMEOUT_MS } from "./routes/internal/_handler-budget";

const productionSmsRule = "Required for production welcome SMS";

const RawEnvSchema = z
  .object({
    NODE_ENV: backendEnvFields.nodeEnv,
    IAM_INTEGRATION_API_PORT: portString(30005),
    IAM_INTEGRATION_API_HTTP_DRAIN_TIMEOUT_MS: backendEnvFields.httpDrainTimeoutMs,
    IAM_INTEGRATION_API_HTTP_IDLE_TIMEOUT_SECONDS: backendEnvFields.httpIdleTimeoutSeconds,
    IAM_INTEGRATION_API_HTTP_MAX_REQUEST_BODY_BYTES: backendEnvFields.httpMaxRequestBodyBytes,
    IAM_INTEGRATION_API_HOSTNAME: optionalHostnameString(),
    IAM_INTEGRATION_API_RETRY_AFTER_SECONDS: intString({ default: 3, min: 1 }),
    IAM_INTEGRATION_API_DATABASE_URL: backendEnvFields.databaseUrl,
    IAM_INTEGRATION_API_DB_POOL_MAX: backendEnvFields.dbPoolMax,
    IAM_INTEGRATION_API_DB_IDLE_TIMEOUT_SECONDS: backendEnvFields.dbIdleTimeoutSeconds.transform(
      (value) => value ?? 30,
    ),
    IAM_INTEGRATION_API_DB_CONNECT_TIMEOUT_SECONDS: backendEnvFields.dbConnectTimeoutSeconds.transform(
      (value) => value ?? 5,
    ),
    IAM_INTEGRATION_API_DB_STATEMENT_TIMEOUT_MS: backendEnvFields.dbStatementTimeoutMs,
    IAM_INTEGRATION_API_INTERNAL_QUERY_POOL_MAX: intString({ default: INTERNAL_QUERY_POOL_MAX, min: 1, max: 100 }),
    IAM_INTEGRATION_API_INTERNAL_STATEMENT_TIMEOUT_MS: intString({ default: INTERNAL_STATEMENT_TIMEOUT_MS, min: 1 }),
    IAM_INTEGRATION_API_INTERNAL_HANDLER_TIMEOUT_MS: intString({ default: INTERNAL_HANDLER_TIMEOUT_MS, min: 1 }),
    IAM_INTEGRATION_API_REDIS_URL: backendEnvFields.redisUrl,
    IAM_INTEGRATION_API_REDIS_COMMAND_TIMEOUT_MS: backendEnvFields.redisCommandTimeoutMs,
    IAM_INTEGRATION_API_REDIS_MAX_RETRIES_PER_REQUEST: backendEnvFields.redisMaxRetriesPerRequest,
    IAM_INTEGRATION_API_CLIENT_CACHE_TTL_SECONDS: backendEnvFields.clientCacheTtlSeconds,
    IAM_INTEGRATION_API_SUBJECT_ACCESS_CACHE_TTL_SECONDS: backendEnvFields.subjectAccessCacheTtlSeconds,
    IAM_INTEGRATION_API_LOG_LEVEL: backendEnvFields.logLevel,
    IAM_INTEGRATION_API_LOG_FORMAT: backendEnvFields.logFormat,
    IAM_INTEGRATION_API_LOG_EXTRA_REDACT_PATHS: backendEnvFields.logExtraRedactPaths,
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
    http: {
      retryAfterSeconds: raw.IAM_INTEGRATION_API_RETRY_AFTER_SECONDS,
      drainTimeoutMs: raw.IAM_INTEGRATION_API_HTTP_DRAIN_TIMEOUT_MS,
      idleTimeoutSeconds: raw.IAM_INTEGRATION_API_HTTP_IDLE_TIMEOUT_SECONDS,
      maxRequestBodyBytes: raw.IAM_INTEGRATION_API_HTTP_MAX_REQUEST_BODY_BYTES,
    },
    databaseUrl: raw.IAM_INTEGRATION_API_DATABASE_URL,
    dbPool: {
      max: raw.IAM_INTEGRATION_API_DB_POOL_MAX,
      idleTimeoutSeconds: raw.IAM_INTEGRATION_API_DB_IDLE_TIMEOUT_SECONDS,
      connectTimeoutSeconds: raw.IAM_INTEGRATION_API_DB_CONNECT_TIMEOUT_SECONDS,
      statementTimeoutMs: raw.IAM_INTEGRATION_API_DB_STATEMENT_TIMEOUT_MS,
    },
    internal: {
      poolMax: raw.IAM_INTEGRATION_API_INTERNAL_QUERY_POOL_MAX,
      statementTimeoutMs: raw.IAM_INTEGRATION_API_INTERNAL_STATEMENT_TIMEOUT_MS,
      handlerTimeoutMs: raw.IAM_INTEGRATION_API_INTERNAL_HANDLER_TIMEOUT_MS,
    },
    redis: {
      ...raw.IAM_INTEGRATION_API_REDIS_URL,
      commandTimeout: raw.IAM_INTEGRATION_API_REDIS_COMMAND_TIMEOUT_MS,
      maxRetriesPerRequest: raw.IAM_INTEGRATION_API_REDIS_MAX_RETRIES_PER_REQUEST,
    },
    clientCacheTtlSeconds: raw.IAM_INTEGRATION_API_CLIENT_CACHE_TTL_SECONDS,
    subjectAccessCacheTtlSeconds: raw.IAM_INTEGRATION_API_SUBJECT_ACCESS_CACHE_TTL_SECONDS,
    log: {
      level: raw.IAM_INTEGRATION_API_LOG_LEVEL,
      format: raw.IAM_INTEGRATION_API_LOG_FORMAT,
      extraRedactPaths: raw.IAM_INTEGRATION_API_LOG_EXTRA_REDACT_PATHS,
    },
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
