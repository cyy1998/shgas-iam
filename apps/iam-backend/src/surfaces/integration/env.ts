import {
  intString,
  logFormatSchema,
  logLevelSchema,
  namespaceString,
  nodeEnvSchema,
  optionalHostnameString,
  optionalHttpUrlString,
  optionalNonEmptyString,
  parseEnvSchema,
  portString,
  postgresUrlString,
} from "@backend/platform/runtime/env-schema";
import { redisUrlString } from "@backend/platform/runtime/redis/config";
import { z } from "zod";

const productionSmsRule = "Required for production welcome SMS";

const RawEnvSchema = z
  .object({
    NODE_ENV: nodeEnvSchema(),
    IAM_INTEGRATION_API_PORT: portString(30005),
    IAM_INTEGRATION_API_HOSTNAME: optionalHostnameString(),
    IAM_INTEGRATION_API_DATABASE_URL: postgresUrlString(),
    IAM_INTEGRATION_API_REDIS_URL: redisUrlString(),
    IAM_INTEGRATION_API_LOG_LEVEL: logLevelSchema(),
    IAM_INTEGRATION_API_LOG_FORMAT: logFormatSchema(),
    IAM_INTEGRATION_API_SESSION_KERNEL_NAMESPACE: namespaceString("iam:session"),
    IAM_INTEGRATION_API_USER_SESSION_TTL_SECONDS: intString({ default: 86400, min: 1 }),
    IAM_INTEGRATION_API_CLIENT_SESSION_TTL_SECONDS: intString({ default: 86400, min: 1 }),
    IAM_INTEGRATION_API_SMS_URL: optionalHttpUrlString(),
    IAM_INTEGRATION_API_SMS_SIGNATURE_KEY: optionalNonEmptyString(),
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
    databaseUrl: raw.IAM_INTEGRATION_API_DATABASE_URL,
    redis: raw.IAM_INTEGRATION_API_REDIS_URL,
    log: { level: raw.IAM_INTEGRATION_API_LOG_LEVEL, format: raw.IAM_INTEGRATION_API_LOG_FORMAT },
    sessionKernel: {
      namespace: raw.IAM_INTEGRATION_API_SESSION_KERNEL_NAMESPACE,
      userSessionTtlSeconds: raw.IAM_INTEGRATION_API_USER_SESSION_TTL_SECONDS,
      clientSessionTtlSeconds: raw.IAM_INTEGRATION_API_CLIENT_SESSION_TTL_SECONDS,
    },
    sms: raw.NODE_ENV === "production" && smsUrl && signatureKey ? { smsUrl, signatureKey } : undefined,
  };
}

export type Env = ReturnType<typeof parseIntegrationApiEnv>;
