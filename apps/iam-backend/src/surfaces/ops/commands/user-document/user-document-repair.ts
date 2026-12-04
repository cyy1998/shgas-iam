import { parseArgs } from "node:util";
import type { UserDocumentRepairOptions } from "@backend/documents/core/user/maintenance";
import { runMaintenanceCommandWithLifecycle } from "@backend/platform/runtime/maintenance";
import { type CommandContext, createCommandLogger } from "@backend/surfaces/ops/command-context";
import { parseCommandDeadline } from "../deadline-option";

interface UserDocumentRepairCliOptions extends UserDocumentRepairOptions {
  deadlineMs: number;
  subjectAccessOnly?: boolean;
}

export function parseUserDocumentRepairArgs(argv: string[]): UserDocumentRepairCliOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      "stale-before": { type: "string" },
      limit: { type: "string" },
      "subject-access-only": { type: "boolean" },
      "deadline-ms": { type: "string" },
      "retry-user-id": { type: "string" },
      "retry-version": { type: "string" },
      force: { type: "boolean" },
    },
    strict: true,
  });

  const limit = values.limit === undefined ? undefined : Number(values.limit);
  const staleBefore = values["stale-before"] === undefined ? undefined : new Date(values["stale-before"]);
  const retryUserId = values["retry-user-id"] === undefined ? undefined : Number(values["retry-user-id"]);
  const retryVersion = values["retry-version"];
  if (values.force && (retryUserId !== undefined || retryVersion !== undefined || values["subject-access-only"]))
    throw new RangeError("force cannot be combined with targeted retry or subject-access-only");
  if (
    (retryUserId === undefined) !== (retryVersion === undefined) ||
    (retryUserId !== undefined && (!Number.isSafeInteger(retryUserId) || retryUserId < 1)) ||
    (retryVersion !== undefined && !/^[1-9]\d*$/.test(retryVersion)) ||
    (retryUserId !== undefined && values["subject-access-only"])
  )
    throw new RangeError(
      "Explicit retry requires a positive retry-user-id and canonical retry-version without subject-access-only",
    );
  if (
    (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) ||
    (staleBefore !== undefined && !Number.isFinite(staleBefore.getTime()))
  )
    throw new RangeError("repair requires a positive safe limit and valid stale-before");
  return {
    deadlineMs: parseCommandDeadline(values["deadline-ms"]),
    staleBefore: values["stale-before"] === undefined ? undefined : new Date(values["stale-before"]),
    limit: values.limit === undefined ? undefined : Number(values.limit),
    subjectAccessOnly: values["subject-access-only"],
    ...(values.force ? { force: true } : {}),
    ...(retryUserId !== undefined && retryVersion !== undefined
      ? { retryPostPublication: { userId: retryUserId, version: retryVersion } }
      : {}),
  };
}

async function main(args: string[], context: CommandContext) {
  const options = parseUserDocumentRepairArgs(args);
  const { parseUserDocumentCommandEnv } = await import("@backend/surfaces/ops/env");
  const env = parseUserDocumentCommandEnv(context.env, context.stderr);
  const { LoggerSourceApp } = await import("@backend/platform/runtime/logger");
  const logger = createCommandLogger(context, {
    nodeEnv: env.nodeEnv,
    logLevel: env.log.level,
    logFormat: env.log.format,
    sourceApp: LoggerSourceApp.Ops,
  });
  const { createUserDocumentCommandComposition } = await import("@backend/documents/jobs/documents/command");
  let composition: ReturnType<typeof createUserDocumentCommandComposition> | undefined;
  const report = await runMaintenanceCommandWithLifecycle({
    signals: context,
    deadlineMs: options.deadlineMs,
    async shutdown(reason) {
      await composition?.shutdown(reason);
    },
    async run(signal) {
      composition = createUserDocumentCommandComposition({
        env,
        logger,
        deadlineMs: options.deadlineMs,
        subjectAccessOnly: options.subjectAccessOnly
          ? { shutdownMessage: "Ops Subject Access repair shutting down" }
          : undefined,
        limit: env.userDocument.backfillBatchSize,
        signal,
      });
      await composition.connect();
      if (options.subjectAccessOnly) return await composition.repairSubjectAccess({ ...options, signal });
      return await composition.repair({ ...options, signal });
    },
  });
  if (report.subjectAccess.failed || report.transitionRecovery.failed) context.exitCode = 1;
}
export async function run(args: string[], context: CommandContext = process) {
  try {
    await main(args, context);
  } catch {
    context.exitCode = context.exitCode || 1;
    context.stderr.write("User Document repair failed; durable work remains for retry.\n");
  }
}
