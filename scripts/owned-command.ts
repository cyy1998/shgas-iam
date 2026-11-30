import { createWriteStream, fchmodSync, fstatSync } from "node:fs";
import process from "node:process";
import { finished } from "node:stream/promises";
import { spawnOwnedProcessTree, waitForOwnedProcessTree } from "@iam/runtime/process";

export type OwnedCommandOptions = {
  executable: string;
  args?: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  cleanupTimeoutMs?: number;
  inheritOutput?: boolean;
  logFile?: string;
  // Each pipe has its own filter. A null chunk flushes buffered output.
  filterOutput?: () => (chunk: Buffer | null) => string;
  onExecutionFailure?: () => void;
};

export type OwnedCommandResult = { exitCode: number; signal: NodeJS.Signals | null; output: string };

export async function runOwnedCommand(options: OwnedCommandOptions): Promise<OwnedCommandResult> {
  options.signal?.throwIfAborted();
  const { logFile, filterOutput } = options;
  const stdoutFilter = filterOutput?.();
  const stderrFilter = filterOutput?.();
  let log: ReturnType<typeof createWriteStream> | undefined;
  try {
    log = logFile ? createWriteStream(logFile, { flags: "w", mode: 0o600 }) : undefined;
  } catch (error) {
    options.onExecutionFailure?.();
    throw new Error(`Could not save command log ${logFile}`, { cause: error });
  }
  const logResult =
    log &&
    finished(log, { cleanup: true }).catch((error) => {
      options.onExecutionFailure?.();
      return new Error(`Could not save command log ${logFile}`, { cause: error });
    });
  log?.once("open", (fd: number) => {
    try {
      const stats = fstatSync(fd);
      // The mode passed to createWriteStream only applies to newly created files.
      if (stats.isFile() && (stats.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    } catch (error) {
      log?.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  });
  let child: ReturnType<typeof spawnOwnedProcessTree>;
  try {
    child = spawnOwnedProcessTree({
      executable: options.executable,
      args: options.args ?? [],
      cwd: options.cwd,
      env: options.env ?? process.env,
    });
  } catch (error) {
    // End normally so closing an unused log still reports a failed open.
    log?.end();
    const logFailure = await logResult;
    if (logFailure) throw new AggregateError([error, logFailure], "Owned command failed with multiple errors");
    throw error;
  }
  let output = "";
  const capture = (chunk: Buffer | string, stream: NodeJS.WritableStream) => {
    if (chunk.length === 0) return;
    output = (output + chunk.toString()).slice(-128 * 1024);
    if (options.inheritOutput) stream.write(chunk);
    if (log && !log.destroyed && !log.write(chunk)) {
      child.stdout.pause();
      child.stderr.pause();
    }
  };
  const resumeOutput = () => {
    child.stdout.resume();
    child.stderr.resume();
  };
  log?.on("drain", resumeOutput);
  // Keep draining both pipes after losing the log destination.
  log?.once("close", resumeOutput);
  const captureStdout = (chunk: Buffer) => capture(stdoutFilter ? stdoutFilter(chunk) : chunk, process.stdout);
  const captureStderr = (chunk: Buffer) => capture(stderrFilter ? stderrFilter(chunk) : chunk, process.stderr);
  child.stdout.on("data", captureStdout);
  child.stderr.on("data", captureStderr);
  const { outcome, executionFailure, cleanupFailure } = await waitForOwnedProcessTree(child, {
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? 30 * 60_000,
    cleanupTimeoutMs: options.cleanupTimeoutMs ?? 5000,
    onExecutionFailure: options.onExecutionFailure,
  });
  const failures: unknown[] = [];
  if (executionFailure) failures.push(executionFailure.error);
  if (cleanupFailure) failures.push(new Error("Owned command process tree cleanup failed", { cause: cleanupFailure }));
  child.stdout.off("data", captureStdout);
  child.stderr.off("data", captureStderr);
  if (stdoutFilter) capture(stdoutFilter(null), process.stdout);
  if (stderrFilter) capture(stderrFilter(null), process.stderr);
  log?.end();
  const logFailure = await logResult;
  if (logFailure) failures.push(logFailure);
  if (outcome && outcome.exitCode !== 0 && failures.length > 0)
    failures.unshift(new Error(`Owned command failed with exit ${outcome.exitCode ?? 1}`));
  if (failures.length > 1) throw new AggregateError(failures, "Owned command failed with multiple errors");
  if (failures.length === 1) throw failures[0];
  if (!outcome) throw new Error("Owned command produced no outcome");
  return { ...outcome, exitCode: outcome.exitCode ?? 1, output };
}

export function formatResourceFailure(error: unknown): string {
  if (error instanceof AggregateError) return `${error.message}\n${error.errors.map(formatResourceFailure).join("\n")}`;
  return error instanceof Error
    ? `${error.message}${error.cause ? `\n${formatResourceFailure(error.cause)}` : ""}`
    : String(error);
}
