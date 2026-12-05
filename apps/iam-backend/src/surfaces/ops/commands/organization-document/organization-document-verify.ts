import { parseArgs } from "node:util";
import type { OrganizationDocumentVerificationReport } from "@backend/documents/core/organization/maintenance";
import { runMaintenanceCommandWithLifecycle } from "@backend/platform/runtime/maintenance";
import { type CommandContext, createCommandLogger, runDocumentCommand } from "@backend/surfaces/ops/command-context";
import { parseCommandDeadline } from "../deadline-option";

export async function runOrganizationDocumentVerifyCommand(
  deps: {
    verifier: { verify: (options?: { signal?: AbortSignal }) => Promise<OrganizationDocumentVerificationReport> };
    logger: { info: (data: Record<string, unknown>, message: string) => void };
  },
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  deps.logger.info({}, "Organization document full verification started");
  const report = await deps.verifier.verify({ signal });
  signal?.throwIfAborted();
  deps.logger.info({ ...report }, "Organization document full verification completed");
  return report;
}

type CreateComposition = (options: {
  databaseUrl: string;
  logger: ReturnType<typeof createCommandLogger>;
  deadlineMs: number;
}) => {
  verifier: Parameters<typeof runOrganizationDocumentVerifyCommand>[0]["verifier"];
  shutdown: (reason: string) => Promise<void>;
};

async function main(args: string[], createComposition: CreateComposition, context: CommandContext) {
  const { values } = parseArgs({
    args: args,
    strict: true,
    options: { "deadline-ms": { type: "string" } },
  });
  const deadlineMs = parseCommandDeadline(values["deadline-ms"]);
  const { parseOrganizationDocumentVerifyCommandEnv } = await import("@backend/surfaces/ops/env");
  const env = parseOrganizationDocumentVerifyCommandEnv(context.env, context.stderr);
  const logger = createCommandLogger(context, env);
  const composition = createComposition({
    logger,
    databaseUrl: env.databaseUrl,
    deadlineMs,
  });
  const report = await runMaintenanceCommandWithLifecycle({
    signals: context,
    deadlineMs,
    shutdown: composition.shutdown,
    run: (signal) => runOrganizationDocumentVerifyCommand({ verifier: composition.verifier, logger }, signal),
  });
  if (report.status === "failed") context.exitCode = 1;
}

export async function run(args: string[], createComposition: CreateComposition, context: CommandContext = process) {
  await runDocumentCommand(
    context,
    "Organization document verification failed; keep maintenance active and inspect the full report.",
    () => main(args, createComposition, context),
  );
}
