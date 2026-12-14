import { z } from "zod";
import {
  hostnameString,
  httpUrlString,
  intString,
  nonEmptyString,
  optionalNonEmptyString,
  parseEnvSchema,
  portString,
  postgresUrlString,
} from "./env-schema";
import { gatewayLogLevelSchema } from "./log-level";

const scopeSegmentPattern = /^[a-z0-9][a-z0-9-]*$/;
const gatewayEnvRule = "must be a lowercase scope env segment";
const apisixAdminUrlRule = "must not include credentials, a query or a fragment";
const apisixRequestTimeoutRule = "must not exceed IAM_GATEWAY_OPERATION_TIMEOUT_MS";
const shutdownTimeoutRule = "must exceed IAM_GATEWAY_OPERATION_TIMEOUT_MS";

const RawEnvSchema = z
  .object({
    IAM_GATEWAY_ENV: nonEmptyString().regex(scopeSegmentPattern, gatewayEnvRule),
    IAM_GATEWAY_DATABASE_URL: postgresUrlString(),
    IAM_GATEWAY_DB_POOL_MAX: intString({ default: 4, min: 1, max: 100 }),
    IAM_GATEWAY_APISIX_ADMIN_URL: httpUrlString().refine((value) => {
      const authority = value.split("/", 3)[2];
      return !authority?.includes("@") && !/[?#]/u.test(value);
    }, apisixAdminUrlRule),
    IAM_GATEWAY_APISIX_ADMIN_KEY: nonEmptyString(),
    IAM_GATEWAY_HOSTNAME: hostnameString("0.0.0.0"),
    IAM_GATEWAY_PORT: portString(30004),
    IAM_GATEWAY_LOG_LEVEL: optionalNonEmptyString().pipe(gatewayLogLevelSchema),
    IAM_GATEWAY_MAX_REQUEST_BYTES: intString({ default: 1_048_576, min: 1, max: 16_777_216 }),
    IAM_GATEWAY_OPERATION_TIMEOUT_MS: intString({ default: 60_000, min: 1, max: 240_000 }),
    IAM_GATEWAY_APISIX_REQUEST_TIMEOUT_MS: intString({ default: 10_000, min: 1, max: 240_000 }),
    IAM_GATEWAY_SHUTDOWN_TIMEOUT_MS: intString({ default: 70_000, min: 1, max: 300_000 }),
  })
  .superRefine((raw, ctx) => {
    if (raw.IAM_GATEWAY_APISIX_REQUEST_TIMEOUT_MS > raw.IAM_GATEWAY_OPERATION_TIMEOUT_MS) {
      ctx.addIssue({
        code: "custom",
        path: ["IAM_GATEWAY_APISIX_REQUEST_TIMEOUT_MS"],
        message: apisixRequestTimeoutRule,
      });
    }
    if (raw.IAM_GATEWAY_SHUTDOWN_TIMEOUT_MS <= raw.IAM_GATEWAY_OPERATION_TIMEOUT_MS) {
      ctx.addIssue({ code: "custom", path: ["IAM_GATEWAY_SHUTDOWN_TIMEOUT_MS"], message: shutdownTimeoutRule });
    }
  });

export function parseGatewayEnv(source: NodeJS.ProcessEnv = process.env) {
  const raw = parseEnvSchema(RawEnvSchema, source, {
    label: "Gateway startup",
    ruleDescriptions: [gatewayEnvRule, apisixAdminUrlRule, apisixRequestTimeoutRule, shutdownTimeoutRule],
  });
  return {
    env: raw.IAM_GATEWAY_ENV,
    databaseUrl: raw.IAM_GATEWAY_DATABASE_URL,
    dbPoolMax: raw.IAM_GATEWAY_DB_POOL_MAX,
    apisixAdminUrl: raw.IAM_GATEWAY_APISIX_ADMIN_URL,
    apisixAdminKey: raw.IAM_GATEWAY_APISIX_ADMIN_KEY,
    hostname: raw.IAM_GATEWAY_HOSTNAME,
    port: raw.IAM_GATEWAY_PORT,
    logLevel: raw.IAM_GATEWAY_LOG_LEVEL,
    maxRequestBytes: raw.IAM_GATEWAY_MAX_REQUEST_BYTES,
    operationTimeoutMs: raw.IAM_GATEWAY_OPERATION_TIMEOUT_MS,
    apisixRequestTimeoutMs: raw.IAM_GATEWAY_APISIX_REQUEST_TIMEOUT_MS,
    shutdownTimeoutMs: raw.IAM_GATEWAY_SHUTDOWN_TIMEOUT_MS,
  };
}

export type GatewayEnv = ReturnType<typeof parseGatewayEnv>;
