import { parseArgs } from "node:util";
import { type CommandContext, createCommandLogger, runDocumentCommand } from "@backend/surfaces/ops/command-context";
import { parseCommandDeadline } from "../deadline-option";

async function main(args: string[], context: CommandContext) {
  const { values } = parseArgs({
    args,
    strict: true,
    options: { "batch-size": { type: "string" }, "deadline-ms": { type: "string" } },
  });
  const deadlineMs = parseCommandDeadline(values["deadline-ms"]);
  const { parseUserDocumentCommandEnv } = await import("@backend/surfaces/ops/env");
  const env = parseUserDocumentCommandEnv(context.env, context.stderr);
  const batchSize =
    values["batch-size"] === undefined ? env.userDocument.backfillBatchSize : Number(values["batch-size"]);
  if (!Number.isSafeInteger(batchSize) || batchSize < 1)
    throw new RangeError("batchSize must be a positive safe integer");
  const logger = createCommandLogger(context, env);
  const { executeDocumentCommand } = await import("@backend/documents/jobs/documents/command");
  await executeDocumentCommand({
    kind: "user",
    env,
    logger,
    signals: context,
    deadlineMs,
    command: { operation: "backfill", batchSize },
  });
}

export async function run(args: string[], context: CommandContext = process) {
  await runDocumentCommand(context, "User Document backfill failed; durable work remains for retry.", () =>
    main(args, context),
  );
}
