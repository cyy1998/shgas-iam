import { parseArgs } from "node:util";
import { type CommandContext, createCommandLogger, runDocumentCommand } from "@backend/surfaces/ops/command-context";
import { parseCommandDeadline } from "../deadline-option";

async function main(args: string[], context: CommandContext) {
  const { values } = parseArgs({
    args,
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
  const { executeDocumentCommand } = await import("@backend/documents/jobs/documents/command");
  await executeDocumentCommand({
    kind: "organization",
    env,
    logger,
    signals: context,
    deadlineMs,
    command: { operation: "backfill", batchSize },
  });
}

export async function run(args: string[], context: CommandContext = process) {
  await runDocumentCommand(context, "Organization document backfill failed; inspect structured logs.", () =>
    main(args, context),
  );
}
