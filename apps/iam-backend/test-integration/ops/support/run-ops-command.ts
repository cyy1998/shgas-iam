import { expect } from "bun:test";
import { EventEmitter } from "node:events";
import { buildLoggerOptions } from "@backend/platform/runtime/logger";
import { runOps } from "@backend/surfaces/ops/bootstrap";
import type { CommandContext } from "@backend/surfaces/ops/command-context";
import pino from "pino";

export async function runOpsCommand(
  options: { args: string[]; env: NodeJS.ProcessEnv; expectedExitCode?: number },
  interruptWhen?: (signal: AbortSignal) => Promise<void>,
) {
  let output = "";
  let stdout = "";
  let stderr = "";
  const emitter = new EventEmitter();
  const stdoutSink = {
    write: (message: string) => {
      output += message;
      stdout += message;
    },
  };
  const stderrSink = {
    write: (message: string) => {
      output += message;
      stderr += message;
    },
  };
  const context: CommandContext = {
    env: options.env,
    stdout: stdoutSink,
    stderr: stderrSink,
    exitCode: 0,
    once: emitter.once.bind(emitter),
    off: emitter.off.bind(emitter),
    logger: (config) => pino(buildLoggerOptions(config), stdoutSink),
  };
  const completion = runOps(options.args, context, () => {});
  if (interruptWhen) {
    const controller = new AbortController();
    const ready = interruptWhen(AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]));
    try {
      await Promise.race([
        ready,
        completion.then(() => {
          throw new Error("Ops command finished before interruption readiness");
        }),
      ]);
      expect(emitter.emit("SIGTERM")).toBe(true);
    } catch (error) {
      emitter.emit("SIGTERM");
      throw error;
    } finally {
      controller.abort();
      await Promise.allSettled([ready, completion]);
    }
  }
  await completion;
  expect({ exitCode: context.exitCode, output }).toMatchObject({ exitCode: options.expectedExitCode ?? 0 });
  return { exitCode: context.exitCode, output, stdout, stderr };
}
