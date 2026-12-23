import { parseArgs } from "node:util";
import { type CommandContext, createCommandLogger, runDocumentCommand } from "@backend/surfaces/ops/command-context";
import { parseCommandDeadline } from "../deadline-option";

interface UserDocumentRepairCliOptions {
  staleBefore?: Date;
  limit?: number;
  deadlineMs: number;
}

export function parseUserDocumentRepairArgs(argv: string[]): UserDocumentRepairCliOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      "stale-before": { type: "string" },
      limit: { type: "string" },
      "deadline-ms": { type: "string" },
    },
    strict: true,
  });

  const limit = values.limit === undefined ? undefined : Number(values.limit);
  const staleBefore = values["stale-before"] === undefined ? undefined : new Date(values["stale-before"]);
  if (
    (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) ||
    (staleBefore !== undefined && !Number.isFinite(staleBefore.getTime()))
  )
    throw new RangeError("repair requires a positive safe limit and valid stale-before");
  return {
    deadlineMs: parseCommandDeadline(values["deadline-ms"]),
    staleBefore,
    limit,
  };
}

async function main(args: string[], context: CommandContext) {
  const options = parseUserDocumentRepairArgs(args);
  const { parseUserDocumentCommandEnv } = await import("@backend/surfaces/ops/env");
  const env = parseUserDocumentCommandEnv(context.env, context.stderr);
  const logger = createCommandLogger(context, env);
  const deadlineMs = options.deadlineMs;
  const limit = options.limit ?? env.userDocument.backfillBatchSize;
  const staleBefore = options.staleBefore ?? new Date(Date.now() - env.userDocument.repairStaleSeconds * 1000);
  const { executeDocumentCommand } = await import("@backend/documents/jobs/documents/command");
  await executeDocumentCommand({
    kind: "user",
    env,
    logger,
    signals: context,
    deadlineMs,
    command: { operation: "repair", limit, staleBefore },
  });
}

export async function run(args: string[], context: CommandContext = process) {
  await runDocumentCommand(context, "User Document repair failed; durable work remains for retry.", () =>
    main(args, context),
  );
}
