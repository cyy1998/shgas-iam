import { createClientCallbackCommands } from "@backend/directory/client/callback-commands";
import { verifyEmployments } from "@backend/directory/employment/verify";
import {
  type InitializationInput,
  type InitializationSecrets,
  initializeSourceFacts,
} from "@backend/directory/initialization/source";
import { createOrganizationDocumentVerifier } from "@backend/documents/core/organization/maintenance";
import { createCurrentUserDocumentPostgresReadiness } from "@backend/documents/core/user/maintenance";
import { clearDocumentJobs, migrateDocumentQueues } from "@backend/documents/jobs";
import { createDocumentCommandComposition } from "@backend/documents/jobs/documents/command";
import { createDocumentBackfillDrainProbe } from "@backend/documents/jobs/documents/drain";
import { createStrictClientCacheInvalidation } from "@backend/identity/client-snapshot";
import { createOwnedDatabase } from "@backend/platform/db";
import { type AuditActionMaintenanceMode, runAuditActionMaintenance } from "@backend/platform/db/audit";
import { createMaintenancePostgresResources } from "@backend/platform/db/maintenance";
import { runDatabaseMigrations } from "@backend/platform/db/migrate";
import { truncateApplicationData } from "@backend/platform/db/reset";
import type { ClientSsoSecretPepperConfig } from "@backend/platform/runtime/client-sso-secret";
import { closeMaintenanceResources, createMaintenanceRedis } from "@backend/platform/runtime/maintenance";
import type { RedisConfig } from "@backend/platform/runtime/redis/config";
import type { Logger } from "pino";
import type { CommandContext } from "./command-context";
import { initializePrepared } from "./commands/initialization/initialize";
import type { SeedPipelineCompositions } from "./commands/seed/seed-init";
import { loadOpsEnvironment } from "./env";

export { loadOpsEnvironment };

type Command = { run: (args: string[], context?: CommandContext) => Promise<void> };
type CommandEntry = { load: () => Promise<Command>; prefix: string[] };

function loadWithDependency<Dependency>(
  load: () => Promise<{ run: (args: string[], dependency: Dependency, context?: CommandContext) => Promise<void> }>,
  dependency: Dependency,
): CommandEntry["load"] {
  return async () => {
    const { run } = await load();
    return { run: (args, context) => run(args, dependency, context) };
  };
}

const loadAuditActionMaintenance = loadWithDependency(
  () => import("./commands/audit-action-maintenance"),
  runAuditActionMaintenanceCommand,
);

const loadClientCallback = loadWithDependency(
  () => import("./commands/client-callback"),
  createClientCallbackCommandComposition,
);

const seed: SeedPipelineCompositions = {
  initialize: (run) => initializePrepared(run, createInitializationCommandComposition),
  drain: createDocumentBackfillDrainProbe,
  userDocumentVerify: async (args, context) => {
    const { run } = await import("./commands/user-document/user-document-readiness");
    return run(args, createUserDocumentReadinessCommandComposition, context);
  },
  organizationDocumentVerify: async (args, context) => {
    const { run } = await import("./commands/organization-document/organization-document-verify");
    return run(args, createOrganizationDocumentVerifyCommandComposition, context);
  },
};

const commands = {
  db: {
    migrate: {
      load: loadWithDependency(
        () => import("./commands/db-migrate"),
        (options: Parameters<typeof runDatabaseMigrations>[0]) => runDatabaseMigrations(options, migrateDocumentQueues),
      ),
      prefix: [],
    },
  },
  seed: {
    init: { load: loadWithDependency(() => import("./commands/seed/seed-init"), seed), prefix: [] },
    reset: {
      load: loadWithDependency(() => import("./commands/seed/seed-reset"), {
        ...seed,
        truncateApplicationData: (options: Parameters<typeof truncateApplicationData>[0]) =>
          truncateApplicationData(options, clearDocumentJobs),
      }),
      prefix: [],
    },
  },
  client: {
    "add-callback": { load: loadClientCallback, prefix: ["add-callback"] },
    "remove-callback": { load: loadClientCallback, prefix: ["remove-callback"] },
  },
  document: {
    sync: {
      load: loadWithDependency(() => import("./commands/document/document-sync"), {
        user: createUserDocumentReadinessCommandComposition,
        organization: createOrganizationDocumentVerifyCommandComposition,
        drain: createDocumentBackfillDrainProbe,
        backfill: createDocumentCommandComposition,
      }),
      prefix: [],
    },
  },
  "user-document": {
    backfill: { load: () => import("./commands/user-document/user-document-backfill"), prefix: [] },
    repair: { load: () => import("./commands/user-document/user-document-repair"), prefix: [] },
    "verify-postgres": {
      load: loadWithDependency(
        () => import("./commands/user-document/user-document-readiness"),
        createUserDocumentReadinessCommandComposition,
      ),
      prefix: [],
    },
  },
  "organization-document": {
    backfill: { load: () => import("./commands/organization-document/organization-document-backfill"), prefix: [] },
    repair: { load: () => import("./commands/organization-document/organization-document-repair"), prefix: [] },
    verify: {
      load: loadWithDependency(
        () => import("./commands/organization-document/organization-document-verify"),
        createOrganizationDocumentVerifyCommandComposition,
      ),
      prefix: [],
    },
  },
  session: {
    inventory: { load: () => import("./commands/session-clear/session-clear"), prefix: ["inventory"] },
    apply: { load: () => import("./commands/session-clear/session-clear"), prefix: ["apply"] },
    verify: { load: () => import("./commands/session-clear/session-clear"), prefix: ["verify"] },
  },
  employment: {
    verify: {
      load: loadWithDependency(
        () => import("./commands/employment/employment-verify"),
        createEmploymentVerifyCommandComposition,
      ),
      prefix: [],
    },
  },
  initialize: {
    source: {
      load: loadWithDependency(
        () => import("./commands/initialization/initialize"),
        createInitializationCommandComposition,
      ),
      prefix: [],
    },
  },
  "audit-action": {
    inventory: { load: loadAuditActionMaintenance, prefix: ["inventory"] },
    apply: { load: loadAuditActionMaintenance, prefix: ["apply"] },
    verify: { load: loadAuditActionMaintenance, prefix: ["verify"] },
  },
} satisfies Record<string, Record<string, CommandEntry>>;

function help(group?: keyof typeof commands, operation?: string) {
  console.log(`iam-ops ${group ?? "<group>"} ${operation ?? "<operation>"} [options]`);
  for (const [name, operations] of Object.entries(commands)) {
    if (!group || name === group) console.log(`  ${name}: ${Object.keys(operations).join(", ")}`);
  }
  const options: Record<string, string> = {
    db: "migrate [--deadline-ms <ms>] uses IAM_OPS_MIGRATIONS_FOLDER",
    seed: "init --input <file> | reset --confirm --input <file> [--deadline-ms <ms>]",
    client: "--client <code> --callback <url> --redirect <pattern> [--deadline-ms <ms>]",
    document:
      "sync [--writers-stopped --drained] [--deadline-ms <ms>] verifies both document types in parallel. Both flags enable backfill after you stop traffic and drain work.",
    "user-document":
      "backfill / verify: --batch-size <n> --deadline-ms <ms>; repair: --limit <n> --stale-before <date> --deadline-ms <ms>",
    "organization-document":
      "backfill: --batch-size <n>; repair: --limit <n> --stale-before <date>; all operations: --deadline-ms <ms>",
    session: "--writers-stopped --drained [--deadline-ms <ms>]",
    employment: "verify is a read-only full inventory diagnostic; no repair or filtering options",
    initialize: "source: --input <file> [--deadline-ms <ms>]",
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
  const entry = (commands[selectedGroup] as Record<string, CommandEntry>)[operation];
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
}) {
  const postgres = createMaintenancePostgresResources({ ...options, scope: "user" });
  const gate = createCurrentUserDocumentPostgresReadiness({
    db: postgres.db,
    clock: { nowDate: () => new Date() },
    config: { buildBatchSize: options.buildBatchSize },
  });
  let closing: Promise<void> | undefined;
  return {
    async verify(input: { batchSize: number; signal?: AbortSignal }) {
      return await gate.verify(input);
    },
    shutdown(reason: string) {
      options.logger.info(
        { reason, applicationName: postgres.applicationName },
        "User Document PostgreSQL readiness command shutting down",
      );
      closing ??= postgres.close(reason);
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

function createClientCallbackCommandComposition(options: {
  databaseUrl: string;
  deadlineMs: number;
  redis: RedisConfig;
  signal: AbortSignal;
}) {
  const postgres = createMaintenancePostgresResources({
    databaseUrl: options.databaseUrl,
    deadlineMs: options.deadlineMs,
    scope: "callback",
  });
  const connection = createMaintenanceRedis(options.redis, options.signal);
  return {
    commands: createClientCallbackCommands({
      db: postgres.db,
      signal: options.signal,
      invalidateClientCache: createStrictClientCacheInvalidation(connection),
    }),
    connect: connection.connect,
    shutdown(reason: string) {
      connection.close();
      return postgres.close(reason);
    },
  };
}

export function createInitializationCommandComposition(options: {
  databaseUrl: string;
  deadlineMs: number;
  passwordHashRounds: number;
  clientSsoSecretPeppers: ClientSsoSecretPepperConfig;
}) {
  const postgres = createMaintenancePostgresResources({
    databaseUrl: options.databaseUrl,
    deadlineMs: options.deadlineMs,
    scope: "user",
  });
  return {
    initializeSource: (input: InitializationInput, secrets: InitializationSecrets) =>
      initializeSourceFacts(postgres.db, input, secrets, options.clientSsoSecretPeppers, {
        passwordHashRounds: options.passwordHashRounds,
      }),
    close: postgres.close,
  };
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
