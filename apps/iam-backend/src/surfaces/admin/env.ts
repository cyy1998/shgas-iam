import {
  backendEnvFields,
  intString,
  optionalHostnameString,
  parseEnvSchema,
  portString,
} from "@backend/platform/runtime/env-schema";
import type { RedisConfig } from "@backend/platform/runtime/redis/config";
import { z } from "zod";

function listString(defaultValue: string) {
  return z
    .string()
    .default(defaultValue)
    .transform((value) =>
      value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    );
}

const RawEnvSchema = z.object({
  IAM_ADMIN_API_DATABASE_URL: backendEnvFields.databaseUrl,
  IAM_ADMIN_API_PASSWORD_HASH_ROUNDS: backendEnvFields.passwordHashRounds,
  IAM_ADMIN_API_GENERATED_PASSWORD_LENGTH: intString({ default: 8, min: 8, max: 64 }),
  IAM_ADMIN_API_HOSTNAME: optionalHostnameString(),
  IAM_ADMIN_API_PORT: portString(30001),
  NODE_ENV: backendEnvFields.nodeEnv,
  IAM_ADMIN_API_REDIS_URL: backendEnvFields.redisUrl,
  IAM_ADMIN_API_LOG_LEVEL: backendEnvFields.logLevel,
  IAM_ADMIN_API_LOG_FORMAT: backendEnvFields.logFormat,
  IAM_ADMIN_API_ADMIN_CLIENT_CODES: listString("iam-admin"),
  IAM_ADMIN_API_SESSION_KERNEL_NAMESPACE: backendEnvFields.sessionKernelNamespace,
  IAM_ADMIN_API_USER_SESSION_TTL_SECONDS: backendEnvFields.sessionTtlSeconds,
  IAM_ADMIN_API_CLIENT_SESSION_TTL_SECONDS: backendEnvFields.sessionTtlSeconds,
});

type RawEnv = z.infer<typeof RawEnvSchema>;

export interface Env extends Record<string, unknown> {
  databaseUrl: string;
  passwordHashRounds: number;
  hostname?: string;
  port: number;
  nodeEnv: string;
  redis: RedisConfig;
  log: {
    level: string;
    format: "auto" | "json" | "pretty";
  };
  auth: {
    adminClientCodes: string[];
    generatedPasswordLength: number;
  };
  sessionKernel: {
    namespace: string;
    userSessionTtlSeconds: number;
    clientSessionTtlSeconds: number;
  };
}

function toAdminApiEnv(raw: RawEnv): Env {
  return {
    databaseUrl: raw.IAM_ADMIN_API_DATABASE_URL,
    passwordHashRounds: raw.IAM_ADMIN_API_PASSWORD_HASH_ROUNDS,
    hostname: raw.IAM_ADMIN_API_HOSTNAME,
    port: raw.IAM_ADMIN_API_PORT,
    nodeEnv: raw.NODE_ENV,
    redis: raw.IAM_ADMIN_API_REDIS_URL,
    log: {
      level: raw.IAM_ADMIN_API_LOG_LEVEL,
      format: raw.IAM_ADMIN_API_LOG_FORMAT,
    },
    auth: {
      adminClientCodes: raw.IAM_ADMIN_API_ADMIN_CLIENT_CODES,
      generatedPasswordLength: raw.IAM_ADMIN_API_GENERATED_PASSWORD_LENGTH,
    },
    sessionKernel: {
      namespace: raw.IAM_ADMIN_API_SESSION_KERNEL_NAMESPACE,
      userSessionTtlSeconds: raw.IAM_ADMIN_API_USER_SESSION_TTL_SECONDS,
      clientSessionTtlSeconds: raw.IAM_ADMIN_API_CLIENT_SESSION_TTL_SECONDS,
    },
  };
}

export function readAdminApiEnv(source: NodeJS.ProcessEnv): Env {
  return toAdminApiEnv(parseEnvSchema(RawEnvSchema, source, { label: "Admin API" }));
}

export function parseAdminApiEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return readAdminApiEnv(source);
}
