import { parseArgs } from "node:util";
import { verifyEmployments } from "@backend/directory/employment/verify";
import { createMaintenancePostgresResources } from "@backend/platform/db/maintenance";
import { closeMaintenanceResources } from "@backend/platform/runtime/maintenance";
import { type CommandContext, createCommandLogger } from "@backend/surfaces/ops/command-context";

async function main(args: string[], context: CommandContext) {
  parseArgs({ args, strict: true, allowPositionals: false, options: {} });
  const { parseEmploymentCommandEnv } = await import("@backend/surfaces/ops/env");
  const env = parseEmploymentCommandEnv(context.env, context.stderr);
  const { LoggerSourceApp } = await import("@backend/platform/runtime/logger");
  const logger = createCommandLogger(context, {
    nodeEnv: env.nodeEnv,
    logLevel: env.log.level,
    logFormat: env.log.format,
    sourceApp: LoggerSourceApp.Ops,
  });
  // Keep the diagnostic's existing disabled statement deadline.
  const resources = createMaintenancePostgresResources({ databaseUrl: env.databaseUrl, deadlineMs: 0 });
  try {
    logger.info({}, "Employment verification started");
    const report = await verifyEmployments(resources.db);
    logger.info({ ...report }, "Employment verification completed");
    if (report.status === "failed") context.exitCode = 1;
  } catch (error) {
    await closeMaintenanceResources([Promise.reject(error), resources.close("command-completed")]);
  }
  await resources.close("command-completed");
}

export async function run(args: string[], context: CommandContext = process) {
  try {
    await main(args, context);
  } catch {
    context.exitCode = 1;
    context.stderr.write("Employment verification failed; inspect structured logs for the report.\n");
  }
}
