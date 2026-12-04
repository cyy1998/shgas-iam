import { parseArgs } from "node:util";
import { closeMaintenanceResources } from "@backend/platform/runtime/maintenance";
import { createEmploymentVerifyCommandComposition } from "@backend/surfaces/ops/bootstrap";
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
  const command = createEmploymentVerifyCommandComposition(env.databaseUrl);
  try {
    logger.info({}, "Employment verification started");
    const report = await command.verify();
    logger.info({ ...report }, "Employment verification completed");
    if (report.status === "failed") context.exitCode = 1;
  } catch (error) {
    await closeMaintenanceResources([Promise.reject(error), command.close("command-completed")]);
  }
  await command.close("command-completed");
}

export async function run(args: string[], context: CommandContext = process) {
  try {
    await main(args, context);
  } catch {
    context.exitCode = 1;
    context.stderr.write("Employment verification failed; inspect structured logs for the report.\n");
  }
}
