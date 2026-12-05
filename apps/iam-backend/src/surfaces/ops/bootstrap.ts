import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { verifyEmployments } from "@backend/directory/employment/verify";
import {
  type InitializationInput,
  type InitializationSecrets,
  initializeSourceFacts,
  verifyInitializationSource,
} from "@backend/directory/initialization/source";
import { createOrganizationDocumentVerifier } from "@backend/documents/core/organization/maintenance";
import { createInternalUserDocumentQueryRepository, parsePublishedUserDocumentRow } from "@backend/documents/core/user";
import {
  createCurrentUserDocumentPostgresReadiness,
  createCurrentUserDocumentRedisAccessReadiness,
} from "@backend/documents/core/user/maintenance";
import {
  createDocumentFactsCacheRecord,
  createSubjectFactsRedisInspector,
} from "@backend/documents/core/user/subject-facts";
import { completeInitializationAccess } from "@backend/identity/account-lifecycle/initialization";
import { createSubjectAccessBootstrap } from "@backend/identity/subject-access/redis";
import { createOwnedDatabase, type Database } from "@backend/platform/db";
import { type AuditActionMaintenanceMode, runAuditActionMaintenance } from "@backend/platform/db/audit";
import { createMaintenancePostgresResources } from "@backend/platform/db/maintenance";
import { closeMaintenanceResources, createOfflineMaintenanceRedis } from "@backend/platform/runtime/maintenance";
import type { RedisConfig } from "@backend/platform/runtime/redis/config";
import type Redis from "ioredis";
import type { Logger } from "pino";
import type { CommandContext } from "./command-context";
import { loadOpsEnvironment } from "./env";

export type { AuditActionMaintenanceMode };
export { loadOpsEnvironment };

const commands = {
  "user-document": {
    backfill: { load: () => import("./commands/user-document/user-document-backfill"), prefix: [] },
    repair: { load: () => import("./commands/user-document/user-document-repair"), prefix: [] },
    "verify-postgres": {
      load: () => import("./commands/user-document/user-document-readiness"),
      prefix: ["verify-postgres"],
    },
    "verify-redis": {
      load: () => import("./commands/user-document/user-document-readiness"),
      prefix: ["verify-redis"],
    },
  },
  "organization-document": {
    backfill: { load: () => import("./commands/organization-document/organization-document-backfill"), prefix: [] },
    repair: { load: () => import("./commands/organization-document/organization-document-repair"), prefix: [] },
    verify: { load: () => import("./commands/organization-document/organization-document-verify"), prefix: [] },
  },
  session: {
    inventory: { load: () => import("./commands/session-clear/session-clear"), prefix: ["inventory"] },
    apply: { load: () => import("./commands/session-clear/session-clear"), prefix: ["apply"] },
    verify: { load: () => import("./commands/session-clear/session-clear"), prefix: ["verify"] },
  },
  "client-snapshot": {
    repair: { load: () => import("./commands/client-runtime/client-snapshot-maintenance"), prefix: ["repair"] },
    verify: { load: () => import("./commands/client-runtime/client-snapshot-maintenance"), prefix: ["verify"] },
  },
  employment: { verify: { load: () => import("./commands/employment/employment-verify"), prefix: [] } },
  initialize: {
    source: { load: () => import("./commands/initialization/initialize"), prefix: ["source"] },
    access: { load: () => import("./commands/initialization/initialize"), prefix: ["access"] },
  },
  "audit-action": {
    inventory: { load: () => import("./commands/audit-action-maintenance"), prefix: ["inventory"] },
    apply: { load: () => import("./commands/audit-action-maintenance"), prefix: ["apply"] },
    verify: { load: () => import("./commands/audit-action-maintenance"), prefix: ["verify"] },
  },
} satisfies Record<
  string,
  Record<
    string,
    { load: () => Promise<{ run: (args: string[], context?: CommandContext) => Promise<void> }>; prefix: string[] }
  >
>;

function help(group?: keyof typeof commands, operation?: string) {
  console.log(`iam-ops ${group ?? "<group>"} ${operation ?? "<operation>"} [options]`);
  for (const [name, operations] of Object.entries(commands)) {
    if (!group || name === group) console.log(`  ${name}: ${Object.keys(operations).join(", ")}`);
  }
  const options: Record<string, string> = {
    "user-document":
      "backfill / verify: --batch-size <n> --deadline-ms <ms>; repair: --limit <n> --stale-before <date> --deadline-ms <ms> [--subject-access-only | --force | --retry-user-id <id> --retry-version <version>]",
    "organization-document":
      "backfill: --batch-size <n>; repair: --limit <n> --stale-before <date>; all operations: --deadline-ms <ms>",
    session:
      "--layout unified --owner <all|kernel|custom-sso|oidc> --kernel-namespace <value> --custom-namespace <value> --oidc-namespace <value> --writers-stopped --drained [--deadline-ms <ms>]",
    "client-snapshot":
      "repair: --client-code <code>; full repair / verify: --all --writers-stopped --drained; --deadline-ms <ms>",
    employment: "verify is a read-only full inventory diagnostic; no repair or filtering options",
    initialize: "source / access: --input <file> [--deadline-ms <ms>]",
    "audit-action": "inventory / verify are read-only; apply requires --writers-stopped",
  };
  if (group) console.log(options[group]);
  console.log(
    "Use --help at any command. Connection settings use IAM_OPS_*; source configuration is apps/iam-backend/env/ops/.env.",
  );
}

export async function runOps(args: string[], context: CommandContext = process, loadEnvironment = loadOpsEnvironment) {
  args = args.filter((argument) => argument !== "--");
  const [group, operation, ...options] = args;
  if (!group || group === "--help" || group === "-h" || group === "help") return help();
  if (!Object.hasOwn(commands, group)) throw new Error("Unknown Ops command");
  const selectedGroup = group as keyof typeof commands;
  if (!operation || operation === "--help" || operation === "-h") return help(selectedGroup);
  if (!Object.hasOwn(commands[selectedGroup], operation)) throw new Error("Unknown Ops command");
  const entry = (
    commands[selectedGroup] as Record<
      string,
      { load: () => Promise<{ run: (args: string[], context?: CommandContext) => Promise<void> }>; prefix: string[] }
    >
  )[operation];
  if (!entry) throw new Error("Unknown Ops command");
  if (options.includes("--help") || options.includes("-h")) return help(selectedGroup, operation);
  loadEnvironment();
  const command = await entry.load();
  await command.run([...entry.prefix, ...options], context);
}

export function createOrganizationDocumentVerifyCommandComposition(options: {
  databaseUrl: string;
  logger: Logger;
  deadlineMs: number;
}) {
  const resources = createMaintenancePostgresResources(options);
  let closing: Promise<void> | undefined;
  return {
    verifier: createOrganizationDocumentVerifier({ db: resources.db }),
    shutdown(reason: string) {
      options.logger.info(
        { reason, applicationName: resources.applicationName },
        "Organization document verification command shutting down",
      );
      closing ??= resources.close(reason);
      return closing;
    },
  };
}

export function createUserDocumentReadinessCommandComposition(options: {
  databaseUrl: string;
  buildBatchSize: number;
  logger: { info: Logger["info"] };
  deadlineMs: number;
  signal: AbortSignal;
  redis?: RedisConfig;
}) {
  const postgres = createMaintenancePostgresResources({ ...options, scope: "user" });
  const clock = { nowDate: () => new Date(), now: Date.now };
  const redis = options.redis ? createOfflineMaintenanceRedis(options.redis, options.signal) : undefined;
  const verifierInput = { db: postgres.db, clock, config: { buildBatchSize: options.buildBatchSize } };
  const gate = redis
    ? createCurrentUserDocumentRedisAccessReadiness({
        ...verifierInput,
        subjectFactsRedis: redis.redis,
        subjectAccessBootstrap: createSubjectAccessBootstrap({ redis: redis.redis, random: { uuid: randomUUID } }),
      })
    : createCurrentUserDocumentPostgresReadiness(verifierInput);
  let closing: Promise<void> | undefined;
  return {
    async verify(input: { batchSize: number; signal?: AbortSignal }) {
      if (redis) await redis.connect();
      return await gate.verify(input);
    },
    shutdown(reason: string) {
      options.logger.info(
        { reason, applicationName: postgres.applicationName },
        `User Document ${redis ? "Redis" : "PostgreSQL"} readiness command shutting down`,
      );
      closing ??= closeMaintenanceResources([Promise.resolve().then(() => redis?.close()), postgres.close(reason)]);
      return closing;
    },
  };
}

export function createEmploymentVerifyCommandComposition(databaseUrl: string) {
  // Keep the diagnostic's existing disabled statement deadline.
  const resources = createMaintenancePostgresResources({ databaseUrl, deadlineMs: 0 });
  return {
    verify: () => verifyEmployments(resources.db),
    close: resources.close,
  };
}

export function createInitializationCommandComposition(options: { databaseUrl: string; deadlineMs: number }) {
  const postgres = createMaintenancePostgresResources({
    databaseUrl: options.databaseUrl,
    deadlineMs: options.deadlineMs,
    scope: "user",
  });
  return {
    initializeSource: (input: InitializationInput, secrets: InitializationSecrets) =>
      initializeSourceFacts(postgres.db, input, secrets),
    verifySource: (input: InitializationInput, secrets: InitializationSecrets) =>
      verifyInitializationSource(postgres.db, input, secrets),
    completePublishedAccess: (input: Omit<Parameters<typeof completePublishedInitializationAccess>[0], "db">) =>
      completePublishedInitializationAccess({ ...input, db: postgres.db }),
    close: postgres.close,
  };
}

export async function completePublishedInitializationAccess(input: {
  db: Database;
  runtime: { redis: Redis; clock: { now: () => number; nowDate: () => Date } };
  source: { userId: number; subjectIdentifier: string };
  username: string;
  config: { buildBatchSize: number; batchSize: number };
  signal?: AbortSignal;
}) {
  const { db, runtime, source, config, signal } = input;
  const bootstrap = createSubjectAccessBootstrap({ redis: runtime.redis, random: { uuid: randomUUID } });
  const readinessInput = { db, clock: runtime.clock, config: { buildBatchSize: config.buildBatchSize } };
  const postgres = createCurrentUserDocumentPostgresReadiness(readinessInput);
  const access = createCurrentUserDocumentRedisAccessReadiness({
    ...readinessInput,
    subjectFactsRedis: runtime.redis,
    subjectAccessBootstrap: bootstrap,
  });
  const documents = createInternalUserDocumentQueryRepository(db);
  const inspector = createSubjectFactsRedisInspector(runtime.redis);
  const batch = { batchSize: config.batchSize, signal };
  return await completeInitializationAccess({
    subjectIdentifier: source.subjectIdentifier,
    nowDate: () => runtime.clock.nowDate(),
    signal,
    verifyPostgres: () => postgres.verify(batch),
    async factsArePublished() {
      const row = await documents.getCurrentByUsername(input.username);
      if (!row || row.userId !== source.userId || row.subjectIdentifier !== source.subjectIdentifier) return false;
      const [facts] = await inspector.inspectMany([source.subjectIdentifier]);
      return (
        facts?.status === "valid" &&
        isDeepStrictEqual(facts.record, createDocumentFactsCacheRecord(parsePublishedUserDocumentRow(row)))
      );
    },
    seedMany: bootstrap.seedMany,
    verifyAccess: () => access.verify(batch),
  });
}

export async function runAuditActionMaintenanceCommand(databaseUrl: string, mode: AuditActionMaintenanceMode) {
  const { db, close } = createOwnedDatabase(databaseUrl, {
    max: 1,
    connect_timeout: 10,
    onnotice: () => {},
    connection: {
      application_name: "iam-audit-action-maintenance",
      statement_timeout: 300_000,
      lock_timeout: 10_000,
      idle_in_transaction_session_timeout: 300_000,
    },
  });
  let report: Awaited<ReturnType<typeof runAuditActionMaintenance>>;
  try {
    report = await runAuditActionMaintenance(db.$client, mode);
  } catch (error) {
    await closeMaintenanceResources([Promise.reject(error), close()]);
    throw error;
  }
  await close();
  return report;
}
