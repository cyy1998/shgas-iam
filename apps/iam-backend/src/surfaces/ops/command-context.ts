import { createLogger, type LogFormat, LoggerSourceApp } from "@backend/platform/runtime/logger";
import type { runMaintenanceCommandWithLifecycle } from "@backend/platform/runtime/maintenance";

type CommandSignals = NonNullable<Parameters<typeof runMaintenanceCommandWithLifecycle>[0]["signals"]>;

export type CommandContext = CommandSignals & {
  env: NodeJS.ProcessEnv;
  stdout: { write(message: string): unknown };
  stderr: { write(message: string): unknown };
  logger?: typeof createLogger;
};

export function createCommandLogger(
  context: CommandContext,
  env: { nodeEnv: string; log: { level: string; format: LogFormat; extraRedactPaths?: readonly string[] } },
) {
  return (context.logger ?? createLogger)({
    nodeEnv: env.nodeEnv,
    logLevel: env.log.level,
    logFormat: env.log.format,
    extraRedactPaths: env.log.extraRedactPaths,
    sourceApp: LoggerSourceApp.Ops,
  });
}

export async function runDocumentCommand(context: CommandContext, errorMessage: string, run: () => Promise<void>) {
  try {
    await run();
  } catch {
    context.exitCode = context.exitCode || 1;
    context.stderr.write(`${errorMessage}\n`);
  }
}
