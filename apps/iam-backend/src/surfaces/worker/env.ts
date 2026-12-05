import { DEFAULT_QUEUE_PREFIX } from "@backend/documents/jobs/options";
import {
  backendEnvFields,
  booleanString,
  intString,
  logFormatSchema,
  logLevelSchema,
  nodeEnvSchema,
  optionalHostnameString,
  optionalNonEmptyString,
  parseEnvSchema,
  portString,
  postgresUrlString,
  rootRelativePathString,
} from "@backend/platform/runtime/env-schema";
import {
  MAX_DOCUMENT_REPAIR_DEADLINE_MS,
  repairStaleSecondsEnvOptions,
  repairStaleSecondsSchema,
} from "@backend/platform/runtime/maintenance";
import type { RedisConfig } from "@backend/platform/runtime/redis/config";
import { knownWorkerModuleKeys } from "@backend/surfaces/worker/modules/definitions";
import { z } from "zod";

const moduleSelectionRule = "must be all, none, or a comma-separated list of known module keys";
const routePathRule = "must not include a query or a fragment";
const dashboardAuthRule = "must be true when dashboard is enabled in production";
const dashboardCredentialsRule = "is required when dashboard is enabled in production";
const repairDeadlineRule = "must not exceed the repair interval (REPAIR_INTERVAL_MS)";

export type WorkerModuleSelection = {
  mode: "all" | "none" | "list";
  keys: string[];
};

function moduleSelection(defaultValue: string) {
  return z
    .string()
    .optional()
    .transform((value, ctx) => {
      const raw = value?.trim() || defaultValue;
      if (raw === "all" || raw === "none") {
        return { mode: raw, keys: [] } satisfies WorkerModuleSelection;
      }

      const keys = [
        ...new Set(
          raw
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean),
        ),
      ];
      if (keys.length === 0 || keys.some((key) => !knownWorkerModuleKeys.has(key))) {
        ctx.addIssue({ code: "custom", message: moduleSelectionRule });
        return z.NEVER;
      }

      return { mode: "list", keys } satisfies WorkerModuleSelection;
    });
}

function routePathString(defaultValue: string) {
  return rootRelativePathString(defaultValue, { stripTrailingSlash: true, trim: true }).refine(
    (value) => !/[?#]/u.test(value),
    routePathRule,
  );
}

const RawWorkerEnvSchema = z
  .object({
    IAM_WORKER_DATABASE_URL: backendEnvFields.databaseUrl,
    IAM_WORKER_REDIS_URL: backendEnvFields.redisUrl,
    NODE_ENV: backendEnvFields.nodeEnv,
    IAM_WORKER_LOG_LEVEL: backendEnvFields.logLevel,
    IAM_WORKER_LOG_FORMAT: backendEnvFields.logFormat,
    IAM_WORKER_ENABLED_MODULES: moduleSelection("all"),
    IAM_WORKER_HTTP_ENABLED: booleanString(true),
    IAM_WORKER_HTTP_HOSTNAME: optionalHostnameString(),
    IAM_WORKER_HTTP_PORT: portString(30003),
    IAM_WORKER_HEALTH_PATH: routePathString("/healthz"),
    IAM_WORKER_BULL_BOARD_ENABLED: booleanString(false),
    IAM_WORKER_BULL_BOARD_PATH: routePathString("/admin/queues"),
    IAM_WORKER_BULL_BOARD_QUEUES: moduleSelection("all"),
    IAM_WORKER_BULL_BOARD_AUTH_ENABLED: booleanString(true),
    IAM_WORKER_BULL_BOARD_USERNAME: optionalNonEmptyString(),
    IAM_WORKER_BULL_BOARD_PASSWORD: optionalNonEmptyString(),
    IAM_WORKER_BULL_BOARD_READ_ONLY: booleanString(true),
    IAM_WORKER_USER_DOCUMENT_CONCURRENCY: intString({ default: 2, min: 1 }),
    IAM_WORKER_USER_DOCUMENT_REBUILD_BATCH_SIZE: intString({ default: 100, min: 1 }),
    IAM_WORKER_USER_DOCUMENT_REPAIR_STALE_SECONDS: intString(repairStaleSecondsEnvOptions),
    IAM_WORKER_USER_DOCUMENT_REPAIR_ENABLED: booleanString(false),
    IAM_WORKER_USER_DOCUMENT_REPAIR_INTERVAL_MS: intString({ default: 60_000, min: 1, max: 2_147_483_647 }),
    IAM_WORKER_USER_DOCUMENT_REPAIR_LIMIT: intString({ default: 500, min: 1 }),
    IAM_WORKER_USER_DOCUMENT_REPAIR_DEADLINE_MS: intString({
      default: 30_000,
      min: 1,
      max: MAX_DOCUMENT_REPAIR_DEADLINE_MS,
    }),
    IAM_WORKER_ORGANIZATION_DOCUMENT_CONCURRENCY: intString({ default: 2, min: 1 }),
    IAM_WORKER_ORGANIZATION_DOCUMENT_QUEUE_PREFIX: z.literal(DEFAULT_QUEUE_PREFIX).optional(),
    IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS: intString(repairStaleSecondsEnvOptions),
    IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_ENABLED: booleanString(false),
    IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_INTERVAL_MS: intString({ default: 60_000, min: 1, max: 2_147_483_647 }),
    IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_LIMIT: intString({ default: 500, min: 1 }),
    IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_DEADLINE_MS: intString({
      default: 30_000,
      min: 1,
      max: MAX_DOCUMENT_REPAIR_DEADLINE_MS,
    }),
  })
  .superRefine((raw, ctx) => {
    for (const document of ["USER_DOCUMENT", "ORGANIZATION_DOCUMENT"] as const) {
      const intervalKey = `IAM_WORKER_${document}_REPAIR_INTERVAL_MS` as const;
      const deadlineKey = `IAM_WORKER_${document}_REPAIR_DEADLINE_MS` as const;
      if (raw[deadlineKey] > raw[intervalKey]) {
        ctx.addIssue({ code: "custom", path: [deadlineKey], message: repairDeadlineRule });
      }
    }

    if (raw.NODE_ENV !== "production" || !raw.IAM_WORKER_BULL_BOARD_ENABLED) return;

    if (!raw.IAM_WORKER_BULL_BOARD_AUTH_ENABLED) {
      ctx.addIssue({
        code: "custom",
        path: ["IAM_WORKER_BULL_BOARD_AUTH_ENABLED"],
        message: dashboardAuthRule,
      });
    }

    for (const key of ["IAM_WORKER_BULL_BOARD_USERNAME", "IAM_WORKER_BULL_BOARD_PASSWORD"] as const) {
      if (raw[key] === undefined) ctx.addIssue({ code: "custom", path: [key], message: dashboardCredentialsRule });
    }
  });

type RawWorkerEnv = z.infer<typeof RawWorkerEnvSchema>;

export interface WorkerEnv {
  databaseUrl: string;
  redis: RedisConfig;
  nodeEnv: "development" | "test" | "production";
  log: {
    level: RawWorkerEnv["IAM_WORKER_LOG_LEVEL"];
    format: "auto" | "json" | "pretty";
  };
  modules: {
    enabled: WorkerModuleSelection;
  };
  http: {
    enabled: boolean;
    hostname?: string;
    port: number;
    healthPath: string;
  };
  dashboard: {
    enabled: boolean;
    path: string;
    queues: WorkerModuleSelection;
    authEnabled: boolean;
    username?: string;
    password?: string;
    readOnly: boolean;
  };
  userDocument: {
    concurrency: number;
    rebuildBatchSize: number;
    repairStaleSeconds: number;
    repair: {
      enabled: boolean;
      intervalMs: number;
      limit: number;
      deadlineMs: number;
    };
  };
  organizationDocument: {
    concurrency: number;
    repairStaleSeconds: number;
    repair: {
      enabled: boolean;
      intervalMs: number;
      limit: number;
      deadlineMs: number;
    };
  };
}

function toWorkerEnv(raw: RawWorkerEnv): WorkerEnv {
  return {
    databaseUrl: raw.IAM_WORKER_DATABASE_URL,
    redis: raw.IAM_WORKER_REDIS_URL,
    nodeEnv: raw.NODE_ENV,
    log: {
      level: raw.IAM_WORKER_LOG_LEVEL,
      format: raw.IAM_WORKER_LOG_FORMAT,
    },
    modules: {
      enabled: raw.IAM_WORKER_ENABLED_MODULES,
    },
    http: {
      enabled: raw.IAM_WORKER_HTTP_ENABLED,
      hostname: raw.IAM_WORKER_HTTP_HOSTNAME,
      port: raw.IAM_WORKER_HTTP_PORT,
      healthPath: raw.IAM_WORKER_HEALTH_PATH,
    },
    dashboard: {
      enabled: raw.IAM_WORKER_BULL_BOARD_ENABLED,
      path: raw.IAM_WORKER_BULL_BOARD_PATH,
      queues: raw.IAM_WORKER_BULL_BOARD_QUEUES,
      authEnabled: raw.IAM_WORKER_BULL_BOARD_AUTH_ENABLED,
      username: raw.IAM_WORKER_BULL_BOARD_USERNAME ?? defaultDashboardUsername(raw),
      password: raw.IAM_WORKER_BULL_BOARD_PASSWORD ?? defaultDashboardPassword(raw),
      readOnly: raw.IAM_WORKER_BULL_BOARD_READ_ONLY,
    },
    userDocument: {
      concurrency: raw.IAM_WORKER_USER_DOCUMENT_CONCURRENCY,
      rebuildBatchSize: raw.IAM_WORKER_USER_DOCUMENT_REBUILD_BATCH_SIZE,
      repairStaleSeconds: raw.IAM_WORKER_USER_DOCUMENT_REPAIR_STALE_SECONDS,
      repair: {
        enabled: raw.IAM_WORKER_USER_DOCUMENT_REPAIR_ENABLED,
        intervalMs: raw.IAM_WORKER_USER_DOCUMENT_REPAIR_INTERVAL_MS,
        limit: raw.IAM_WORKER_USER_DOCUMENT_REPAIR_LIMIT,
        deadlineMs: raw.IAM_WORKER_USER_DOCUMENT_REPAIR_DEADLINE_MS,
      },
    },
    organizationDocument: {
      concurrency: raw.IAM_WORKER_ORGANIZATION_DOCUMENT_CONCURRENCY,
      repairStaleSeconds: raw.IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS,
      repair: {
        enabled: raw.IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_ENABLED,
        intervalMs: raw.IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_INTERVAL_MS,
        limit: raw.IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_LIMIT,
        deadlineMs: raw.IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_DEADLINE_MS,
      },
    },
  };
}

function defaultDashboardUsername(raw: RawWorkerEnv) {
  return raw.NODE_ENV === "production" ? undefined : "iam-worker";
}

function defaultDashboardPassword(raw: RawWorkerEnv) {
  return raw.NODE_ENV === "production" ? undefined : "iam-worker-dev";
}

export function parseWorkerEnv(source: NodeJS.ProcessEnv = process.env): WorkerEnv {
  return toWorkerEnv(
    parseEnvSchema(RawWorkerEnvSchema, source, {
      label: "Worker",
      ruleDescriptions: [
        moduleSelectionRule,
        routePathRule,
        dashboardAuthRule,
        dashboardCredentialsRule,
        repairDeadlineRule,
      ],
    }),
  );
}

export default function loadWorkerEnv(): WorkerEnv {
  return parseWorkerEnv(process.env);
}

/** Private normalized input for one isolated repair child, created only by Worker composition. */
const DocumentRepairInvocationSchema = z.object({
  document: z.enum(["user", "organization"]),
  postgresInvocationId: z.uuid(),
  limit: z.number().int().positive(),
  deadlineMs: z.number().int().positive().max(MAX_DOCUMENT_REPAIR_DEADLINE_MS),
  env: z.object({
    nodeEnv: nodeEnvSchema().removeDefault(),
    databaseUrl: postgresUrlString(),
    redis: z.object({
      host: z.string().min(1),
      port: z.number().int().positive().max(65535),
      db: z.number().int().nonnegative(),
      username: z.string().optional(),
      password: z.string().optional(),
    }),
    log: z.object({ level: logLevelSchema().removeDefault(), format: logFormatSchema().removeDefault() }),
    userDocument: z.object({
      rebuildBatchSize: z.number().int().positive(),
      repairStaleSeconds: repairStaleSecondsSchema,
    }),
    organizationDocument: z.object({
      repairStaleSeconds: repairStaleSecondsSchema,
    }),
  }),
});

const repairJsonRule = "must be valid JSON";
const DocumentRepairEnvSchema = z.object({
  IAM_WORKER_DOCUMENT_REPAIR_INPUT: z
    .string()
    .transform((value, ctx): unknown => {
      try {
        return JSON.parse(value);
      } catch {
        ctx.addIssue({ code: "custom", message: repairJsonRule });
        return z.NEVER;
      }
    })
    .pipe(DocumentRepairInvocationSchema),
});

export type DocumentRepairInvocation = z.infer<typeof DocumentRepairInvocationSchema>;
export function parseDocumentRepairInvocation(source: NodeJS.ProcessEnv = process.env): DocumentRepairInvocation {
  return parseEnvSchema(DocumentRepairEnvSchema, source, {
    label: "Worker repair",
    ruleDescriptions: [repairJsonRule],
  }).IAM_WORKER_DOCUMENT_REPAIR_INPUT;
}

export function documentRepairProcessEnv(invocation: DocumentRepairInvocation): NodeJS.ProcessEnv {
  return { ...process.env, IAM_WORKER_DOCUMENT_REPAIR_INPUT: JSON.stringify(invocation) };
}
