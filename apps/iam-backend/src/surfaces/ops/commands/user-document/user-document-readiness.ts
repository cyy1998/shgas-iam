import { parseArgs } from "node:util";
import { runMaintenanceCommandWithLifecycle } from "@backend/platform/runtime/maintenance";
import { type CommandContext, createCommandLogger, runDocumentCommand } from "@backend/surfaces/ops/command-context";
import { parseCommandDeadline } from "../deadline-option";

interface UserDocumentGateReport {
  version: number;
  gate: "postgres";
  verifiedAt: string;
  status: "failed" | "passed";
  counts: Record<string, number>;
  failures: Array<{ code: string; count: number; samples: string[] }>;
}

interface ReadinessLogger {
  info: (data: Record<string, unknown>, message: string) => void;
}

interface GateCommandDeps {
  verifier: {
    verify: (input: { batchSize: number; signal?: AbortSignal }) => Promise<UserDocumentGateReport>;
  };
  logger: ReadinessLogger;
}

export async function runUserDocumentPostgresGateCommand(
  deps: GateCommandDeps,
  options: { batchSize: number; signal?: AbortSignal },
) {
  requirePositiveSafeInteger(options.batchSize, "batchSize");
  deps.logger.info({ gate: "postgres", batchSize: options.batchSize }, "User Document gate started");
  const report = await deps.verifier.verify(options);
  deps.logger.info({ ...report }, "User Document PostgreSQL gate completed");
  return report;
}

export function userDocumentGateExitCode(report: Pick<UserDocumentGateReport, "status">) {
  return report.status === "failed" ? 1 : 0;
}

function parseReadinessArgs(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "batch-size": { type: "string" },
      "deadline-ms": { type: "string" },
    },
    strict: true,
  });
  return {
    deadlineMs: parseCommandDeadline(values["deadline-ms"]),
    batchSize: values["batch-size"] === undefined ? undefined : Number(values["batch-size"]),
  };
}

type CreateComposition = (options: {
  databaseUrl: string;
  buildBatchSize: number;
  logger: ReturnType<typeof createCommandLogger>;
  deadlineMs: number;
}) => GateCommandDeps["verifier"] & {
  shutdown: (reason: string) => Promise<void>;
};

async function main(args: string[], createComposition: CreateComposition, context: CommandContext) {
  const options = parseReadinessArgs(args);
  const { parseUserDocumentPostgresReadinessCommandEnv } = await import("@backend/surfaces/ops/env");
  const env = parseUserDocumentPostgresReadinessCommandEnv(context.env, context.stderr);
  const batchSize = options.batchSize ?? env.userDocument.backfillBatchSize;
  requirePositiveSafeInteger(batchSize, "batchSize");
  const logger = createCommandLogger(context, env);
  let composition: ReturnType<CreateComposition> | undefined;
  const report = await runMaintenanceCommandWithLifecycle({
    signals: context,
    deadlineMs: options.deadlineMs,
    async shutdown(reason) {
      await composition?.shutdown(reason);
    },
    async run(signal) {
      composition = createComposition({
        databaseUrl: env.databaseUrl,
        buildBatchSize: env.userDocument.rebuildBatchSize,
        logger,
        deadlineMs: options.deadlineMs,
      });
      return await runUserDocumentPostgresGateCommand({ verifier: composition, logger }, { batchSize, signal });
    },
  });
  context.exitCode = userDocumentGateExitCode(report);
}

export async function run(args: string[], createComposition: CreateComposition, context: CommandContext = process) {
  await runDocumentCommand(
    context,
    "User Document readiness failed; inspect structured logs for the gate report.",
    () => main(args, createComposition, context),
  );
}

function requirePositiveSafeInteger(value: number, name: string) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
}
