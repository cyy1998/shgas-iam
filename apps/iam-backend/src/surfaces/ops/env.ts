import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import {
  backendEnvFields,
  intString,
  parseEnvSchema,
  validateActivePepperVersion,
} from "@backend/platform/runtime/env-schema";
import { repairStaleSecondsEnvOptions } from "@backend/platform/runtime/maintenance";
import { z } from "zod";
import type { CommandContext } from "./command-context";

/** Only the Ops entrypoint loads its environment file; inherited process variables take precedence. */
export function loadOpsEnvironment(file = new URL("../../../env/ops/.env", import.meta.url)) {
  try {
    const values = parseEnv(readFileSync(file, "utf8"));
    for (const [key, value] of Object.entries(values)) {
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

const logging = {
  NODE_ENV: backendEnvFields.nodeEnv,
  IAM_OPS_LOG_LEVEL: backendEnvFields.logLevel,
  IAM_OPS_LOG_FORMAT: backendEnvFields.logFormat,
  IAM_OPS_LOG_EXTRA_REDACT_PATHS: backendEnvFields.logExtraRedactPaths,
};
const postgres = {
  IAM_OPS_DATABASE_URL: backendEnvFields.databaseUrl,
};
const RawOpsEnvSchema = z.object({
  ...postgres,
  ...logging,
});
const redis = {
  IAM_OPS_REDIS_URL: backendEnvFields.redisUrl,
};
const userDocument = {
  IAM_OPS_USER_DOCUMENT_REBUILD_BATCH_SIZE: intString({ default: 100, min: 1 }),
  IAM_OPS_USER_DOCUMENT_BACKFILL_BATCH_SIZE: intString({ default: 500, min: 1 }),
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
    log: {
      level: raw.IAM_OPS_LOG_LEVEL,
      format: raw.IAM_OPS_LOG_FORMAT,
      extraRedactPaths: raw.IAM_OPS_LOG_EXTRA_REDACT_PATHS,
    },
  };
}

export function parseOpsRedisEnv(source: NodeJS.ProcessEnv, stderr: CommandContext["stderr"] = process.stderr) {
  return parse(z.object(redis), source, stderr).IAM_OPS_REDIS_URL;
}
export function parseEmploymentCommandEnv(
  source: NodeJS.ProcessEnv,
  stderr: CommandContext["stderr"] = process.stderr,
) {
  return toPostgresCommandEnv(parse(RawOpsEnvSchema, source, stderr));
}
export function parsePostgresMaintenanceEnv(
  source: NodeJS.ProcessEnv,
  stderr: CommandContext["stderr"] = process.stderr,
) {
  const raw = parse(z.object(postgres), source, stderr);
  return { databaseUrl: raw.IAM_OPS_DATABASE_URL };
}
export function parseMigrationCommandEnv(source: NodeJS.ProcessEnv, stderr: CommandContext["stderr"] = process.stderr) {
  const raw = parse(RawOpsEnvSchema.extend({ IAM_OPS_MIGRATIONS_FOLDER: z.string().trim().min(1) }), source, stderr);
  return {
    ...toPostgresCommandEnv(raw),
    migrationsFolder: raw.IAM_OPS_MIGRATIONS_FOLDER,
    clientSsoSecretPeppers: parseMigrationClientSsoSecretPeppers(source, stderr),
  };
}
export function parseMigrationClientSsoSecretPeppers(
  source: NodeJS.ProcessEnv,
  stderr: CommandContext["stderr"] = process.stderr,
) {
  if (!source.IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON) return undefined;
  return parseOpsClientSsoSecretPeppers(source, stderr);
}
function parseOpsClientSsoSecretPeppers(source: NodeJS.ProcessEnv, stderr: CommandContext["stderr"]) {
  const raw = parse(
    z
      .object({
        IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON: backendEnvFields.clientSsoSecretPeppers,
        IAM_OPS_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION: backendEnvFields.clientSsoSecretActiveKeyVersion,
      })
      .superRefine((raw, ctx) => {
        validateActivePepperVersion(
          raw.IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON,
          raw.IAM_OPS_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION,
          ctx,
          "IAM_OPS_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION",
        );
      }),
    source,
    stderr,
  );
  return {
    peppers: raw.IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON,
    activeKeyVersion: raw.IAM_OPS_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION,
  };
}
export function parseInitializationCommandEnv(
  source: NodeJS.ProcessEnv,
  stderr: CommandContext["stderr"] = process.stderr,
) {
  const raw = parse(
    RawOpsEnvSchema.extend({ IAM_OPS_PASSWORD_HASH_ROUNDS: intString({ default: 12, min: 4, max: 31 }) }),
    source,
    stderr,
  );
  return {
    ...toPostgresCommandEnv(raw),
    passwordHashRounds: raw.IAM_OPS_PASSWORD_HASH_ROUNDS,
    clientSsoSecretPeppers: parseOpsClientSsoSecretPeppers(source, stderr),
  };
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
      IAM_OPS_USER_DOCUMENT_REPAIR_STALE_SECONDS: intString(repairStaleSecondsEnvOptions),
    }),
    source,
    stderr,
  );
  return {
    ...base,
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
  const raw = parse(
    z.object({
      IAM_OPS_ORGANIZATION_DOCUMENT_BACKFILL_BATCH_SIZE: intString({ default: 500, min: 1 }),
      IAM_OPS_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS: intString(repairStaleSecondsEnvOptions),
    }),
    source,
    stderr,
  );
  return {
    ...parseEmploymentCommandEnv(source, stderr),
    organizationDocument: {
      backfillBatchSize: raw.IAM_OPS_ORGANIZATION_DOCUMENT_BACKFILL_BATCH_SIZE,
      repairStaleSeconds: raw.IAM_OPS_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS,
    },
  };
}
export type OrganizationDocumentBackfillCommandEnv = ReturnType<typeof parseOrganizationDocumentBackfillCommandEnv>;
export type OrganizationDocumentVerifyCommandEnv = ReturnType<typeof parseOrganizationDocumentVerifyCommandEnv>;
