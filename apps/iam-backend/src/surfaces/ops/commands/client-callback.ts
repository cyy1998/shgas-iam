import { parseArgs } from "node:util";
import {
  ClientCallbackUsageError,
  type createClientCallbackCommands,
  parseClientCallbackChange,
} from "@backend/directory/client/callback-commands";
import { runMaintenanceCommandWithLifecycle } from "@backend/platform/runtime/maintenance";
import type { RedisConfig } from "@backend/platform/runtime/redis/config";
import { type CommandContext, createCommandLogger } from "../command-context";
import { parseDocumentRedisEnv, parseEmploymentCommandEnv } from "../env";
import { reportCommandFailure } from "./command-failure";
import { parseCommandDeadline } from "./deadline-option";

type CreateClientCallbackComposition = (options: {
  databaseUrl: string;
  redis: RedisConfig;
  signal: AbortSignal;
  deadlineMs: number;
}) => {
  commands: ReturnType<typeof createClientCallbackCommands>;
  connect: () => Promise<void>;
  shutdown: (reason: string) => Promise<void>;
};

async function main(args: string[], createComposition: CreateClientCallbackComposition, context: CommandContext) {
  const [mode, ...rest] = args;
  if (mode !== "add-callback" && mode !== "remove-callback") {
    context.stderr.write("client 需要 add-callback 或 remove-callback 子命令\n");
    context.exitCode = 2;
    return;
  }
  const { values } = parseArgs({
    args: rest,
    strict: true,
    options: {
      client: { type: "string" },
      callback: { type: "string" },
      redirect: { type: "string" },
      "deadline-ms": { type: "string" },
    },
  });
  const { client, callback, redirect } = values;
  if (!client || !callback || !redirect) {
    context.stderr.write("client 需要 --client <code> --callback <url> --redirect <pattern>\n");
    context.exitCode = 2;
    return;
  }
  const change = parseClientCallbackChange({ clientCode: client, callback, redirect });
  const deadlineMs = parseCommandDeadline(values["deadline-ms"], 60_000);
  const env = {
    ...parseEmploymentCommandEnv(context.env, context.stderr),
    redis: parseDocumentRedisEnv(context.env, context.stderr),
  };
  const logger = createCommandLogger(context, env);
  let composition: ReturnType<CreateClientCallbackComposition> | undefined;
  await runMaintenanceCommandWithLifecycle({
    signals: context,
    deadlineMs,
    shutdown: (reason) => composition?.shutdown(reason) ?? Promise.resolve(),
    run: async (signal) => {
      composition = createComposition({ databaseUrl: env.databaseUrl, redis: env.redis, signal, deadlineMs });
      await composition.connect();
      const result =
        mode === "add-callback"
          ? await composition.commands.addCallback(change)
          : await composition.commands.removeCallback(change);
      // 只记录稳定字段与数量：已有回调地址可能内嵌 Token，逐条输出会随维护日志泄露。
      logger.info(
        {
          clientCode: change.clientCode,
          mode,
          ...result,
        },
        mode === "add-callback" ? "IAM client callback registered" : "IAM client callback removed",
      );
    },
  });
}

export async function run(
  args: string[],
  createComposition: CreateClientCallbackComposition,
  context: CommandContext = process,
) {
  try {
    await main(args, createComposition, context);
  } catch (error) {
    reportCommandFailure(
      context,
      error,
      "IAM client callback command failed.",
      error instanceof ClientCallbackUsageError ? error.message : undefined,
    );
  }
}
