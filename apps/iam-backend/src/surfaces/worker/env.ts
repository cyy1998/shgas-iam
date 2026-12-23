import {
  backendEnvFields,
  booleanString,
  type DatabasePoolConfig,
  intString,
  optionalHostnameString,
  optionalNonEmptyString,
  parseEnvSchema,
  portString,
  rootRelativePathString,
} from "@backend/platform/runtime/env-schema";
import { createOidcSigningKeys, OidcSigningKeyConfigurationError } from "@backend/platform/runtime/oidc-signing";
import type { RedisClientConfig } from "@backend/platform/runtime/redis/connection";
import {
  BACKCHANNEL_LOGOUT_MODULE_KEY,
  isWorkerModuleKey,
  WORKER_MODULE_KEYS,
  type WorkerModuleKey,
} from "@backend/surfaces/worker/modules/keys";
import { z } from "zod";

const moduleSelectionRule = "must be all, none, or a comma-separated list of known module keys";
const logoutKeyRule = "is required for oidc-backchannel-logout";
const routePathRule = "must not include a query or a fragment";

const moduleSelection = z
  .string()
  .optional()
  .transform((value, ctx) => {
    const raw = value?.trim() || "all";
    if (raw === "all") return [...WORKER_MODULE_KEYS];
    if (raw === "none") return [];

    const keys = [
      ...new Set(
        raw
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    ];
    if (keys.length === 0 || !keys.every(isWorkerModuleKey)) {
      ctx.addIssue({ code: "custom", message: moduleSelectionRule });
      return z.NEVER;
    }

    return keys;
  });

const RawWorkerEnvSchema = z
  .object({
    IAM_WORKER_DATABASE_URL: backendEnvFields.databaseUrl,
    IAM_WORKER_DB_POOL_MAX: backendEnvFields.dbPoolMax,
    IAM_WORKER_DB_IDLE_TIMEOUT_SECONDS: backendEnvFields.dbIdleTimeoutSeconds,
    IAM_WORKER_DB_CONNECT_TIMEOUT_SECONDS: backendEnvFields.dbConnectTimeoutSeconds,
    IAM_WORKER_DB_STATEMENT_TIMEOUT_MS: backendEnvFields.dbStatementTimeoutMs,
    IAM_WORKER_REDIS_URL: backendEnvFields.redisUrl,
    IAM_WORKER_REDIS_COMMAND_TIMEOUT_MS: backendEnvFields.redisCommandTimeoutMs,
    IAM_WORKER_REDIS_MAX_RETRIES_PER_REQUEST: backendEnvFields.redisMaxRetriesPerRequest,
    NODE_ENV: backendEnvFields.nodeEnv,
    IAM_WORKER_LOG_LEVEL: backendEnvFields.logLevel,
    IAM_WORKER_LOG_FORMAT: backendEnvFields.logFormat,
    IAM_WORKER_LOG_EXTRA_REDACT_PATHS: backendEnvFields.logExtraRedactPaths,
    IAM_WORKER_ENABLED_MODULES: moduleSelection,
    IAM_WORKER_OIDC_CURRENT_JWK_JSON: optionalNonEmptyString(),
    IAM_WORKER_OIDC_PREVIOUS_JWK_JSON: optionalNonEmptyString(),
    IAM_WORKER_BACKCHANNEL_LOGOUT_POLL_INTERVAL_MS: intString({ default: 1_000, min: 1, max: 2_147_483_647 }),
    IAM_WORKER_BACKCHANNEL_LOGOUT_REQUEST_TIMEOUT_MS: intString({ default: 5_000, min: 1, max: 2_147_483_647 }),
    IAM_WORKER_BACKCHANNEL_LOGOUT_ALLOW_PRIVATE_NETWORKS: booleanString(false),
    IAM_WORKER_BACKCHANNEL_LOGOUT_ALLOW_LOOPBACK: booleanString(false),
    IAM_WORKER_EMPLOYMENT_SWEEP_ENABLED: booleanString(true),
    IAM_WORKER_HTTP_ENABLED: booleanString(true),
    IAM_WORKER_HTTP_HOSTNAME: optionalHostnameString(),
    IAM_WORKER_HTTP_PORT: portString(30003),
    IAM_WORKER_HEALTH_PATH: rootRelativePathString("/healthz", { stripTrailingSlash: true, trim: true }).refine(
      (value) => !/[?#]/u.test(value),
      routePathRule,
    ),
    IAM_WORKER_USER_DOCUMENT_CONCURRENCY: intString({ default: 2, min: 1 }),
    IAM_WORKER_USER_DOCUMENT_REBUILD_BATCH_SIZE: intString({ default: 100, min: 1 }),
    IAM_WORKER_ORGANIZATION_DOCUMENT_CONCURRENCY: intString({ default: 2, min: 1 }),
  })
  .superRefine((raw, ctx) => {
    if (raw.IAM_WORKER_ENABLED_MODULES.includes(BACKCHANNEL_LOGOUT_MODULE_KEY)) {
      const currentJwkJson = raw.IAM_WORKER_OIDC_CURRENT_JWK_JSON;
      if (!currentJwkJson) {
        ctx.addIssue({
          code: "custom",
          path: ["IAM_WORKER_OIDC_CURRENT_JWK_JSON"],
          message: logoutKeyRule,
        });
      } else {
        try {
          createOidcSigningKeys({ currentJwkJson, previousJwkJson: raw.IAM_WORKER_OIDC_PREVIOUS_JWK_JSON });
        } catch (error) {
          if (!(error instanceof OidcSigningKeyConfigurationError)) throw error;
          ctx.addIssue({
            code: "custom",
            path: [error.slot === "current" ? "IAM_WORKER_OIDC_CURRENT_JWK_JSON" : "IAM_WORKER_OIDC_PREVIOUS_JWK_JSON"],
            message: error.message,
          });
        }
      }
    }
  });

type RawWorkerEnv = z.infer<typeof RawWorkerEnvSchema>;

export interface WorkerEnv {
  databaseUrl: string;
  dbPool: DatabasePoolConfig;
  redis: RedisClientConfig;
  nodeEnv: "development" | "test" | "production";
  log: {
    level: RawWorkerEnv["IAM_WORKER_LOG_LEVEL"];
    format: "auto" | "json" | "pretty";
    extraRedactPaths?: string[];
  };
  oidc: { currentJwkJson?: string; previousJwkJson?: string };
  backchannelLogout: {
    pollIntervalMs: number;
    requestTimeoutMs: number;
    allowPrivateNetworks: boolean;
    allowLoopback: boolean;
  };
  employmentSweepEnabled: boolean;
  enabledModules: WorkerModuleKey[];
  http: {
    enabled: boolean;
    hostname?: string;
    port: number;
    healthPath: string;
  };
  userDocument: {
    concurrency: number;
    rebuildBatchSize: number;
  };
  organizationDocument: {
    concurrency: number;
  };
}

function toWorkerEnv(raw: RawWorkerEnv): WorkerEnv {
  return {
    databaseUrl: raw.IAM_WORKER_DATABASE_URL,
    dbPool: {
      max: raw.IAM_WORKER_DB_POOL_MAX,
      idleTimeoutSeconds: raw.IAM_WORKER_DB_IDLE_TIMEOUT_SECONDS,
      connectTimeoutSeconds: raw.IAM_WORKER_DB_CONNECT_TIMEOUT_SECONDS,
      statementTimeoutMs: raw.IAM_WORKER_DB_STATEMENT_TIMEOUT_MS,
    },
    redis: {
      ...raw.IAM_WORKER_REDIS_URL,
      commandTimeout: raw.IAM_WORKER_REDIS_COMMAND_TIMEOUT_MS,
      maxRetriesPerRequest: raw.IAM_WORKER_REDIS_MAX_RETRIES_PER_REQUEST,
    },
    nodeEnv: raw.NODE_ENV,
    log: {
      level: raw.IAM_WORKER_LOG_LEVEL,
      format: raw.IAM_WORKER_LOG_FORMAT,
      extraRedactPaths: raw.IAM_WORKER_LOG_EXTRA_REDACT_PATHS,
    },
    oidc: {
      currentJwkJson: raw.IAM_WORKER_OIDC_CURRENT_JWK_JSON,
      previousJwkJson: raw.IAM_WORKER_OIDC_PREVIOUS_JWK_JSON,
    },
    backchannelLogout: {
      pollIntervalMs: raw.IAM_WORKER_BACKCHANNEL_LOGOUT_POLL_INTERVAL_MS,
      requestTimeoutMs: raw.IAM_WORKER_BACKCHANNEL_LOGOUT_REQUEST_TIMEOUT_MS,
      allowPrivateNetworks: raw.IAM_WORKER_BACKCHANNEL_LOGOUT_ALLOW_PRIVATE_NETWORKS,
      allowLoopback: raw.IAM_WORKER_BACKCHANNEL_LOGOUT_ALLOW_LOOPBACK,
    },
    employmentSweepEnabled: raw.IAM_WORKER_EMPLOYMENT_SWEEP_ENABLED,
    enabledModules: raw.IAM_WORKER_ENABLED_MODULES,
    http: {
      enabled: raw.IAM_WORKER_HTTP_ENABLED,
      hostname: raw.IAM_WORKER_HTTP_HOSTNAME,
      port: raw.IAM_WORKER_HTTP_PORT,
      healthPath: raw.IAM_WORKER_HEALTH_PATH,
    },
    userDocument: {
      concurrency: raw.IAM_WORKER_USER_DOCUMENT_CONCURRENCY,
      rebuildBatchSize: raw.IAM_WORKER_USER_DOCUMENT_REBUILD_BATCH_SIZE,
    },
    organizationDocument: {
      concurrency: raw.IAM_WORKER_ORGANIZATION_DOCUMENT_CONCURRENCY,
    },
  };
}

export function parseWorkerEnv(source: NodeJS.ProcessEnv = process.env): WorkerEnv {
  return toWorkerEnv(
    parseEnvSchema(RawWorkerEnvSchema, source, {
      label: "Worker",
      ruleDescriptions: [moduleSelectionRule, logoutKeyRule, routePathRule],
    }),
  );
}

export default function loadWorkerEnv(): WorkerEnv {
  return parseWorkerEnv(process.env);
}
