import { parseArgs } from "node:util";
import { runMaintenanceCommandWithLifecycle } from "@backend/platform/runtime/maintenance";
import { type CommandContext, createCommandLogger } from "../command-context";
import { parseMigrationCommandEnv } from "../env";
import { reportCommandFailure } from "./command-failure";
import { parseCommandDeadline } from "./deadline-option";

type RunDatabaseMigrations = (options: {
  databaseUrl: string;
  migrationsFolder: string;
  statementTimeoutMs?: number;
  signal?: AbortSignal;
}) => Promise<{ total: number }>;

async function main(args: string[], runMigrations: RunDatabaseMigrations, context: CommandContext) {
  const { values } = parseArgs({ args, strict: true, options: { "deadline-ms": { type: "string" } } });
  const deadlineMs = parseCommandDeadline(values["deadline-ms"], 300_000);
  const env = parseMigrationCommandEnv(context.env, context.stderr);
  const logger = createCommandLogger(context, env);
  const report = await runMaintenanceCommandWithLifecycle({
    signals: context,
    deadlineMs,
    shutdown: () => Promise.resolve(),
    run: (signal) =>
      runMigrations({
        databaseUrl: env.databaseUrl,
        migrationsFolder: env.migrationsFolder,
        statementTimeoutMs: deadlineMs,
        signal,
      }),
  });
  logger.info(report, "IAM database migrations applied");
}

export async function run(args: string[], runMigrations: RunDatabaseMigrations, context: CommandContext = process) {
  try {
    await main(args, runMigrations, context);
  } catch (error) {
    reportCommandFailure(context, error, "Database migration failed. Check the entrypoint environment.");
  }
}
