import {
  hostnameString,
  httpUrlString,
  nonEmptyString,
  parseEnvSchema,
  postgresUrlString,
} from "@iam/runtime/env-schema";
import { z } from "zod";

const apisixAdminUrlRule = "must not include credentials, a query or a fragment";
const apisixRequestTimeoutRule = "must not exceed IAM_GATEWAY_OPERATION_TIMEOUT_MS";
const shutdownTimeoutRule = "must exceed IAM_GATEWAY_OPERATION_TIMEOUT_MS";

const RawEnvSchema = z
  .object({
    IAM_GATEWAY_DATABASE_URL: postgresUrlString(),
    IAM_GATEWAY_APISIX_ADMIN_URL: httpUrlString().refine((value) => {
      const authority = value.split("/", 3)[2];
      return !authority?.includes("@") && !/[?#]/u.test(value);
    }, apisixAdminUrlRule),
    IAM_GATEWAY_APISIX_ADMIN_KEY: nonEmptyString(),
    IAM_GATEWAY_HOSTNAME: hostnameString("0.0.0.0"),
    IAM_GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(30004),
    IAM_GATEWAY_MAX_REQUEST_BYTES: z.coerce.number().int().min(1).max(16_777_216).default(1_048_576),
    IAM_GATEWAY_OPERATION_TIMEOUT_MS: z.coerce.number().int().min(1).max(240_000).default(60_000),
    IAM_GATEWAY_APISIX_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1).max(240_000).default(10_000),
    IAM_GATEWAY_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1).max(300_000).default(70_000),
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
    ruleDescriptions: [apisixAdminUrlRule, apisixRequestTimeoutRule, shutdownTimeoutRule],
  });
  return {
    databaseUrl: raw.IAM_GATEWAY_DATABASE_URL,
    apisixAdminUrl: raw.IAM_GATEWAY_APISIX_ADMIN_URL,
    apisixAdminKey: raw.IAM_GATEWAY_APISIX_ADMIN_KEY,
    hostname: raw.IAM_GATEWAY_HOSTNAME,
    port: raw.IAM_GATEWAY_PORT,
    maxRequestBytes: raw.IAM_GATEWAY_MAX_REQUEST_BYTES,
    operationTimeoutMs: raw.IAM_GATEWAY_OPERATION_TIMEOUT_MS,
    apisixRequestTimeoutMs: raw.IAM_GATEWAY_APISIX_REQUEST_TIMEOUT_MS,
    shutdownTimeoutMs: raw.IAM_GATEWAY_SHUTDOWN_TIMEOUT_MS,
  };
}

export type GatewayEnv = ReturnType<typeof parseGatewayEnv>;
