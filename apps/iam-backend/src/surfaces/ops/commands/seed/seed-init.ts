import { parseArgs } from "node:util";
import type { createDocumentBackfillDrainProbe } from "@backend/documents/jobs/documents/drain";
import type { CommandContext } from "../../command-context";
import { parseOpsRedisEnv } from "../../env";
import { reportCommandFailure } from "../command-failure";
import { parseCommandDeadline } from "../deadline-option";
import { type InitializationRun, prepareInitialization, runInitialization } from "../initialization/initialize";

type Verify = (args: string[], context: CommandContext) => Promise<void>;

export interface SeedPipelineCompositions {
  initialize: (run: InitializationRun) => Promise<void>;
  drain: typeof createDocumentBackfillDrainProbe;
  userDocumentVerify: Verify;
  organizationDocumentVerify: Verify;
}

export type Reset = (options: { databaseUrl: string; statementTimeoutMs: number; signal: AbortSignal }) => Promise<{
  truncatedTables: string[];
  restoredResponsibilityTypes: string[];
  restoredSystemConfigSections: string[];
}>;

export async function runSeedPipeline(
  args: string[],
  compositions: SeedPipelineCompositions,
  context: CommandContext,
  reset?: Reset,
) {
  const { values } = parseArgs({
    args,
    options: {
      ...(reset ? { confirm: { type: "boolean" as const } } : {}),
      input: { type: "string" },
      "deadline-ms": { type: "string" },
    },
  });
  if (reset && !values.confirm) {
    context.stderr.write("seed reset 会清空应用数据，需要显式传入 --confirm\n");
    context.exitCode = 2;
    return;
  }
  if (!values.input) {
    context.stderr.write("缺少 --input <file>\n");
    context.exitCode = 2;
    return;
  }
  const deadlineMs = parseCommandDeadline(values["deadline-ms"], 300_000);
  let prepared: InitializationRun["prepared"];
  try {
    prepared = await prepareInitialization(values.input, context);
    if (reset) parseOpsRedisEnv(context.env, context.stderr);
  } catch {
    context.stderr.write(
      reset ? "种子文件、机密或运行配置未通过校验，拒绝清库\n" : "种子文件、机密或运行配置未通过校验\n",
    );
    context.exitCode = 2;
    return;
  }
  const { env, logger } = prepared;
  await runInitialization(context, prepared, deadlineMs, async (run) => {
    const { signal, shutdowns } = run;
    const drain = compositions.drain({ databaseUrl: env.databaseUrl, deadlineMs });
    shutdowns.push(drain.close);
    // Capture failures before publishing. A fast worker can finish while initialization is still enqueueing.
    let baseline = await drain.baseline();
    signal.throwIfAborted();
    if (reset) {
      const report = await reset({ databaseUrl: env.databaseUrl, statementTimeoutMs: deadlineMs, signal });
      logger.info(report, "IAM application data truncated");
      signal.throwIfAborted();
      baseline = await drain.baseline();
      signal.throwIfAborted();
    }
    await compositions.initialize(run);
    signal.throwIfAborted();
    await drain.waitUntilDrained({ signal, baseline });
  });
  const deadlineArgument = ["--deadline-ms", String(deadlineMs)];
  await compositions.userDocumentVerify(deadlineArgument, context);
  if (context.exitCode) return;
  await compositions.organizationDocumentVerify(deadlineArgument, context);
  if (!context.exitCode) logger.info({}, "IAM seed initialization completed");
}

export async function run(args: string[], compositions: SeedPipelineCompositions, context: CommandContext = process) {
  try {
    await runSeedPipeline(args, compositions, context);
  } catch (error) {
    reportCommandFailure(context, error, "IAM seed initialization failed.");
  }
}
