import { parseArgs } from "node:util";
import type { verifyEmployments } from "@backend/directory/employment/verify";
import { closeMaintenanceResources } from "@backend/platform/runtime/maintenance";
import { type CommandContext, createCommandLogger } from "@backend/surfaces/ops/command-context";

type CreateComposition = (databaseUrl: string) => {
  verify: () => ReturnType<typeof verifyEmployments>;
  close: (reason: string) => Promise<void>;
};

async function main(args: string[], createComposition: CreateComposition, context: CommandContext) {
  parseArgs({ args, strict: true, allowPositionals: false, options: {} });
  const { parseEmploymentCommandEnv } = await import("@backend/surfaces/ops/env");
  const env = parseEmploymentCommandEnv(context.env, context.stderr);
  const logger = createCommandLogger(context, env);
  const command = createComposition(env.databaseUrl);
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

export async function run(args: string[], createComposition: CreateComposition, context: CommandContext = process) {
  try {
    await main(args, createComposition, context);
  } catch {
    context.exitCode = 1;
    context.stderr.write("Employment verification failed; inspect structured logs for the report.\n");
  }
}
