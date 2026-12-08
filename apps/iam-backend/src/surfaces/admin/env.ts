import type { HttpServerConfig } from "@backend/platform/http/server-lifecycle";
import {
  backendEnvFields,
  type DatabasePoolConfig,
  intString,
  optionalHostnameString,
  parseEnvSchema,
  portString,
} from "@backend/platform/runtime/env-schema";
import type { RedisClientConfig } from "@backend/platform/runtime/redis/connection";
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
  IAM_ADMIN_API_DB_POOL_MAX: backendEnvFields.dbPoolMax,
  IAM_ADMIN_API_DB_IDLE_TIMEOUT_SECONDS: backendEnvFields.dbIdleTimeoutSeconds,
  IAM_ADMIN_API_DB_CONNECT_TIMEOUT_SECONDS: backendEnvFields.dbConnectTimeoutSeconds,
  IAM_ADMIN_API_DB_STATEMENT_TIMEOUT_MS: backendEnvFields.dbStatementTimeoutMs,
  IAM_ADMIN_API_PASSWORD_HASH_ROUNDS: backendEnvFields.passwordHashRounds,
  IAM_ADMIN_API_GENERATED_PASSWORD_LENGTH: intString({ default: 8, min: 8, max: 64 }),
  IAM_ADMIN_API_HOSTNAME: optionalHostnameString(),
  IAM_ADMIN_API_PORT: portString(30001),
  IAM_ADMIN_API_HTTP_DRAIN_TIMEOUT_MS: backendEnvFields.httpDrainTimeoutMs,
  IAM_ADMIN_API_HTTP_IDLE_TIMEOUT_SECONDS: backendEnvFields.httpIdleTimeoutSeconds,
  IAM_ADMIN_API_HTTP_MAX_REQUEST_BODY_BYTES: backendEnvFields.httpMaxRequestBodyBytes,
  NODE_ENV: backendEnvFields.nodeEnv,
  IAM_ADMIN_API_REDIS_URL: backendEnvFields.redisUrl,
  IAM_ADMIN_API_REDIS_COMMAND_TIMEOUT_MS: backendEnvFields.redisCommandTimeoutMs,
  IAM_ADMIN_API_REDIS_MAX_RETRIES_PER_REQUEST: backendEnvFields.redisMaxRetriesPerRequest,
  IAM_ADMIN_API_CLIENT_CACHE_TTL_SECONDS: backendEnvFields.clientCacheTtlSeconds,
  IAM_ADMIN_API_SUBJECT_ACCESS_CACHE_TTL_SECONDS: backendEnvFields.subjectAccessCacheTtlSeconds,
  IAM_ADMIN_API_LOG_LEVEL: backendEnvFields.logLevel,
  IAM_ADMIN_API_LOG_FORMAT: backendEnvFields.logFormat,
  IAM_ADMIN_API_LOG_EXTRA_REDACT_PATHS: backendEnvFields.logExtraRedactPaths,
  IAM_ADMIN_API_ADMIN_CLIENT_CODES: listString("iam-admin"),
  IAM_ADMIN_API_SESSION_KERNEL_NAMESPACE: backendEnvFields.sessionKernelNamespace,
  IAM_ADMIN_API_USER_SESSION_TTL_SECONDS: backendEnvFields.sessionTtlSeconds,
  IAM_ADMIN_API_CLIENT_SESSION_TTL_SECONDS: backendEnvFields.sessionTtlSeconds,
});

type RawEnv = z.infer<typeof RawEnvSchema>;

export interface Env extends Record<string, unknown> {
  databaseUrl: string;
  dbPool: DatabasePoolConfig;
  http: HttpServerConfig;
  clientCacheTtlSeconds: number;
  subjectAccessCacheTtlSeconds: number;
  passwordHashRounds: number;
  hostname?: string;
  port: number;
  nodeEnv: string;
  redis: RedisClientConfig;
  log: {
    level: string;
    format: "auto" | "json" | "pretty";
    extraRedactPaths?: string[];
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
    dbPool: {
      max: raw.IAM_ADMIN_API_DB_POOL_MAX,
      idleTimeoutSeconds: raw.IAM_ADMIN_API_DB_IDLE_TIMEOUT_SECONDS,
      connectTimeoutSeconds: raw.IAM_ADMIN_API_DB_CONNECT_TIMEOUT_SECONDS,
      statementTimeoutMs: raw.IAM_ADMIN_API_DB_STATEMENT_TIMEOUT_MS,
    },
    passwordHashRounds: raw.IAM_ADMIN_API_PASSWORD_HASH_ROUNDS,
    hostname: raw.IAM_ADMIN_API_HOSTNAME,
    port: raw.IAM_ADMIN_API_PORT,
    http: {
      drainTimeoutMs: raw.IAM_ADMIN_API_HTTP_DRAIN_TIMEOUT_MS,
      idleTimeoutSeconds: raw.IAM_ADMIN_API_HTTP_IDLE_TIMEOUT_SECONDS,
      maxRequestBodyBytes: raw.IAM_ADMIN_API_HTTP_MAX_REQUEST_BODY_BYTES,
    },
    nodeEnv: raw.NODE_ENV,
    redis: {
      ...raw.IAM_ADMIN_API_REDIS_URL,
      commandTimeout: raw.IAM_ADMIN_API_REDIS_COMMAND_TIMEOUT_MS,
      maxRetriesPerRequest: raw.IAM_ADMIN_API_REDIS_MAX_RETRIES_PER_REQUEST,
    },
    clientCacheTtlSeconds: raw.IAM_ADMIN_API_CLIENT_CACHE_TTL_SECONDS,
    subjectAccessCacheTtlSeconds: raw.IAM_ADMIN_API_SUBJECT_ACCESS_CACHE_TTL_SECONDS,
    log: {
      level: raw.IAM_ADMIN_API_LOG_LEVEL,
      format: raw.IAM_ADMIN_API_LOG_FORMAT,
      extraRedactPaths: raw.IAM_ADMIN_API_LOG_EXTRA_REDACT_PATHS,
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
