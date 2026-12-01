import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { DEFAULT_QUEUE_PREFIX } from "@iam/jobs";
import {
  logFormatSchema,
  logLevelSchema,
  nodeEnvSchema,
  parseEnvSchema,
  postgresUrlString,
} from "@iam/runtime/env-schema";
import { redisUrlString } from "@iam/runtime/redis/config";
import { z } from "zod";
import type { CommandContext } from "./command-context";

/** Only the Ops entrypoint loads this file; inherited process variables take precedence. */
export function loadOpsEnvironment() {
  try {
    const values = parseEnv(readFileSync(new URL("../.env", import.meta.url), "utf8"));
    for (const [key, value] of Object.entries(values)) {
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

const logging = {
  NODE_ENV: nodeEnvSchema(),
  IAM_OPS_LOG_LEVEL: logLevelSchema(),
  IAM_OPS_LOG_FORMAT: logFormatSchema(),
};
const postgres = {
  IAM_OPS_DATABASE_URL: postgresUrlString(),
};
const RawOpsEnvSchema = z.object({
  ...postgres,
  ...logging,
});
const redis = {
  IAM_OPS_REDIS_URL: redisUrlString(),
};
const userDocument = {
  IAM_OPS_USER_DOCUMENT_REBUILD_BATCH_SIZE: z.coerce.number().int().positive().default(100),
  IAM_OPS_USER_DOCUMENT_BACKFILL_BATCH_SIZE: z.coerce.number().int().positive().default(500),
};

function parse<T extends z.ZodObject>(
  schema: T,
  source: NodeJS.ProcessEnv,
  stderr: CommandContext["stderr"],
): z.output<T> {
  return parseEnvSchema(schema, source, {
    label: "Ops",
    writeError: (message) => stderr.write(message),
    includeRuleDescriptions: false,
  });
}

function toPostgresCommandEnv(raw: z.output<typeof RawOpsEnvSchema>) {
  return {
    databaseUrl: raw.IAM_OPS_DATABASE_URL,
    nodeEnv: raw.NODE_ENV,
    log: { level: raw.IAM_OPS_LOG_LEVEL, format: raw.IAM_OPS_LOG_FORMAT },
  };
}

export function parseOfflineMaintenanceEnv(
  source: NodeJS.ProcessEnv,
  stderr: CommandContext["stderr"] = process.stderr,
) {
  return parse(z.object(redis), source, stderr).IAM_OPS_REDIS_URL;
}
export function parseEmploymentCommandEnv(
  source: NodeJS.ProcessEnv,
  stderr: CommandContext["stderr"] = process.stderr,
) {
  return toPostgresCommandEnv(parse(RawOpsEnvSchema, source, stderr));
}
export function parseAuditActionMaintenanceCommandEnv(
  source: NodeJS.ProcessEnv,
  stderr: CommandContext["stderr"] = process.stderr,
) {
  const raw = parse(z.object(postgres), source, stderr);
  return { databaseUrl: raw.IAM_OPS_DATABASE_URL };
}
export function parseUserDocumentPostgresReadinessCommandEnv(
  source: NodeJS.ProcessEnv,
  stderr: CommandContext["stderr"] = process.stderr,
) {
  const raw = parse(RawOpsEnvSchema.extend(userDocument), source, stderr);
  return {
    ...toPostgresCommandEnv(raw),
    userDocument: {
      rebuildBatchSize: raw.IAM_OPS_USER_DOCUMENT_REBUILD_BATCH_SIZE,
      backfillBatchSize: raw.IAM_OPS_USER_DOCUMENT_BACKFILL_BATCH_SIZE,
    },
  };
}
export function parseUserDocumentCommandEnv(
  source: NodeJS.ProcessEnv,
  stderr: CommandContext["stderr"] = process.stderr,
) {
  const base = parseUserDocumentPostgresReadinessCommandEnv(source, stderr);
  const raw = parse(
    z.object({
      IAM_OPS_USER_DOCUMENT_REPAIR_STALE_SECONDS: z.coerce.number().int().positive().max(86_400).default(300),
    }),
    source,
    stderr,
  );
  return {
    ...base,
    redis: parseOfflineMaintenanceEnv(source, stderr),
    userDocument: { ...base.userDocument, repairStaleSeconds: raw.IAM_OPS_USER_DOCUMENT_REPAIR_STALE_SECONDS },
  };
}
export type UserDocumentCommandEnv = ReturnType<typeof parseUserDocumentCommandEnv>;

export function parseOrganizationDocumentVerifyCommandEnv(
  source: NodeJS.ProcessEnv,
  stderr: CommandContext["stderr"] = process.stderr,
) {
  return parseEmploymentCommandEnv(source, stderr);
}
export function parseOrganizationDocumentBackfillCommandEnv(
  source: NodeJS.ProcessEnv,
  stderr: CommandContext["stderr"] = process.stderr,
) {
  const prefix = source.IAM_OPS_ORGANIZATION_DOCUMENT_QUEUE_PREFIX;
  if (prefix !== undefined && prefix !== DEFAULT_QUEUE_PREFIX)
    throw new RangeError(`Organization Search queue prefix is fixed to ${DEFAULT_QUEUE_PREFIX}`);
  const raw = parse(
    z.object({
      IAM_OPS_ORGANIZATION_DOCUMENT_BACKFILL_BATCH_SIZE: z.coerce.number().int().positive().default(500),
      IAM_OPS_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS: z.coerce.number().int().positive().max(86_400).default(300),
    }),
    source,
    stderr,
  );
  return {
    ...parseEmploymentCommandEnv(source, stderr),
    redis: parseOfflineMaintenanceEnv(source, stderr),
    organizationDocument: {
      backfillBatchSize: raw.IAM_OPS_ORGANIZATION_DOCUMENT_BACKFILL_BATCH_SIZE,
      repairStaleSeconds: raw.IAM_OPS_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS,
    },
  };
}
export type OrganizationDocumentBackfillCommandEnv = ReturnType<typeof parseOrganizationDocumentBackfillCommandEnv>;
export type OrganizationDocumentVerifyCommandEnv = ReturnType<typeof parseOrganizationDocumentVerifyCommandEnv>;
