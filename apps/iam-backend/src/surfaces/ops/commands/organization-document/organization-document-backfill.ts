import { parseArgs } from "node:util";
import { runMaintenanceCommandWithLifecycle } from "@backend/platform/runtime/maintenance";
import { type CommandContext, createCommandLogger, runDocumentCommand } from "@backend/surfaces/ops/command-context";
import { parseCommandDeadline } from "../deadline-option";

export interface OrganizationDocumentBackfillCommandDeps {
  processor: {
    backfillAllOrganizations: (options?: {
      batchSize?: number;
      signal?: AbortSignal;
    }) => Promise<{ registered: number; enqueued: number }>;
  };
  logger: { info: (data: Record<string, unknown>, message: string) => void };
}

export async function runOrganizationDocumentBackfillCommand(
  deps: OrganizationDocumentBackfillCommandDeps,
  options: { batchSize: number; signal?: AbortSignal },
) {
  if (!Number.isSafeInteger(options.batchSize) || options.batchSize <= 0)
    throw new RangeError("batchSize must be a positive safe integer");
  const report = await deps.processor.backfillAllOrganizations(options);
  options.signal?.throwIfAborted();
  deps.logger.info(
    { ...report, publication: "not-verified" },
    "Organization document backfill registered; wait for publication and run verification",
  );
  return report;
}

async function main(args: string[], context: CommandContext) {
  const { values } = parseArgs({
    args: args,
    options: { "batch-size": { type: "string" }, "deadline-ms": { type: "string" } },
    strict: true,
  });
  const deadlineMs = parseCommandDeadline(values["deadline-ms"]);
  const { parseOrganizationDocumentBackfillCommandEnv } = await import("@backend/surfaces/ops/env");
  const env = parseOrganizationDocumentBackfillCommandEnv(context.env, context.stderr);
  const batchSize =
    values["batch-size"] === undefined ? env.organizationDocument.backfillBatchSize : Number(values["batch-size"]);
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0)
    throw new RangeError("batchSize must be a positive safe integer");
  const logger = createCommandLogger(context, env);
  const { createOrganizationDocumentCommandComposition } = await import("@backend/documents/jobs/documents/command");
  const composition = createOrganizationDocumentCommandComposition({ env, logger, deadlineMs });
  await runMaintenanceCommandWithLifecycle({
    signals: context,
    deadlineMs,
    shutdown: composition.shutdown,
    run: (signal) =>
      runOrganizationDocumentBackfillCommand({ processor: composition.processor, logger }, { batchSize, signal }),
  });
}

export async function run(args: string[], context: CommandContext = process) {
  await runDocumentCommand(context, "Organization document backfill failed; inspect structured logs.", () =>
    main(args, context),
  );
}
