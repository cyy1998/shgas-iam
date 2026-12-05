import { parseArgs } from "node:util";
import { type CommandContext, createCommandLogger, runDocumentCommand } from "@backend/surfaces/ops/command-context";
import { parseCommandDeadline } from "../deadline-option";

async function main(args: string[], context: CommandContext) {
  const { values } = parseArgs({
    args: args,
    strict: true,
    options: { limit: { type: "string" }, "stale-before": { type: "string" }, "deadline-ms": { type: "string" } },
  });
  const deadlineMs = parseCommandDeadline(values["deadline-ms"]);
  const { parseOrganizationDocumentBackfillCommandEnv } = await import("@backend/surfaces/ops/env");
  const env = parseOrganizationDocumentBackfillCommandEnv(context.env, context.stderr);
  const limit = values.limit === undefined ? env.organizationDocument.backfillBatchSize : Number(values.limit);
  const staleBefore =
    values["stale-before"] === undefined
      ? new Date(Date.now() - env.organizationDocument.repairStaleSeconds * 1000)
      : new Date(values["stale-before"]);
  if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isFinite(staleBefore.getTime()))
    throw new RangeError("repair requires a positive safe limit and valid stale-before");
  const logger = createCommandLogger(context, env);
  const { executeOrganizationDocumentRepair } = await import("@backend/documents/jobs/documents/command");
  const report = await executeOrganizationDocumentRepair({
    env,
    logger,
    signals: context,
    deadlineMs,
    limit,
    cutoff: { staleBefore },
  });
  if (report.failed) context.exitCode = 1;
}

export async function run(args: string[], context: CommandContext = process) {
  await runDocumentCommand(context, "Organization document repair failed; persistent work remains for retry.", () =>
    main(args, context),
  );
}
