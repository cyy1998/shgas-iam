import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import process from "node:process";
import type { Readable } from "node:stream";

export type OwnedProcessTree = ChildProcess & {
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Linux owner 有界停止并等待全部继承本次 ancestry 的执行者，包括 detached / reparented 后代。 */
  readonly closeOwnedProcessTree: (options: { timeoutMs: number; forceAfterMs?: number }) => Promise<void>;
};

export type OwnedProcessTreeReport = {
  outcome?: { exitCode: number | null; signal: NodeJS.Signals | null };
  executionFailure?: { kind: "start" | "abort" | "deadline"; error: unknown };
  cleanupFailure?: unknown;
};

const processMarkersEnvironmentKey = "IAM_OWNED_PROCESS_MARKERS";
const errorCode = (error: unknown) =>
  error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;

function requireLinux() {
  if (process.platform !== "linux") {
    throw new Error(`Owned process trees require Linux or WSL2 (current platform: ${process.platform})`);
  }
}

function inheritedMarkers(value: string | undefined): string[] {
  if (!value) return [];
  const markers: unknown = JSON.parse(value);
  if (!Array.isArray(markers) || markers.some((marker) => typeof marker !== "string"))
    throw new Error("Invalid owned process ancestry");
  return markers;
}

async function linuxOwnedProcesses(marker: string): Promise<number[]> {
  const entries = await readdir("/proc");
  const processes = await Promise.all(
    entries
      .filter((entry) => /^\d+$/.test(entry))
      .map(async (entry) => {
        let environment: string;
        try {
          environment = await readFile(`/proc/${entry}/environ`, "utf8");
        } catch (error) {
          const code = errorCode(error);
          if (code && ["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(code)) return undefined;
          throw error;
        }
        const variable = environment.split("\0").find((value) => value.startsWith(`${processMarkersEnvironmentKey}=`));
        if (!variable) return undefined;
        let markers: unknown;
        try {
          markers = JSON.parse(variable.slice(processMarkersEnvironmentKey.length + 1));
        } catch {
          return undefined;
        }
        return Array.isArray(markers) && markers.includes(marker) ? Number(entry) : undefined;
      }),
  );
  return processes.filter((pid): pid is number => pid !== undefined && pid !== process.pid);
}

async function closeLinuxOwnedProcesses(marker: string, options: { timeoutMs: number; forceAfterMs?: number }) {
  const started = performance.now();
  const forceAfterMs =
    options.forceAfterMs === undefined
      ? Math.min(250, options.timeoutMs / 2)
      : Math.min(options.forceAfterMs, options.timeoutMs * 0.8);
  const signaled = new Set<number>();
  while (true) {
    const processes = await linuxOwnedProcesses(marker);
    if (processes.length === 0) return;
    const elapsed = performance.now() - started;
    const signal = elapsed >= forceAfterMs ? "SIGKILL" : "SIGTERM";
    for (const pid of processes) {
      if (signal === "SIGTERM" && signaled.has(pid)) continue;
      signaled.add(pid);
      try {
        process.kill(pid, signal);
      } catch (error) {
        if (errorCode(error) !== "ESRCH") throw error;
      }
    }
    if (elapsed >= options.timeoutMs) throw new Error(`Owned process tree did not stop within ${options.timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Owns Linux descendants, including those that leave the original process group. */
export function spawnOwnedProcessTree(options: {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}): OwnedProcessTree {
  requireLinux();
  const marker = randomUUID();
  const ancestry = [
    ...new Set([
      ...inheritedMarkers(process.env[processMarkersEnvironmentKey]),
      ...inheritedMarkers(options.env[processMarkersEnvironmentKey]),
    ]),
    marker,
  ];
  const child = spawn(options.executable, options.args, {
    cwd: options.cwd,
    env: { ...options.env, [processMarkersEnvironmentKey]: JSON.stringify(ancestry) },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  Object.defineProperty(child, "closeOwnedProcessTree", {
    value: (cleanupOptions: { timeoutMs: number; forceAfterMs?: number }) =>
      closeLinuxOwnedProcesses(marker, cleanupOptions),
  });
  return child as OwnedProcessTree;
}

function bounded<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    operation,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function stopProcessTree(
  child: OwnedProcessTree,
  closed: Promise<unknown>,
  timeoutMs: number,
  forceAfterMs?: number,
) {
  if (!child.pid) return;
  const deadline = performance.now() + timeoutMs;
  const remaining = () => Math.max(0, deadline - performance.now());
  await child.closeOwnedProcessTree({ timeoutMs: remaining(), forceAfterMs });
  await bounded(closed, remaining(), "Process tree did not close before its cleanup deadline");
}

/** Owns leader exit, interruption and tree shutdown; callers retain output and failure presentation. */
export async function waitForOwnedProcessTree(
  child: OwnedProcessTree,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    cleanupTimeoutMs?: number;
    forceAfterMs?: number;
    onExecutionFailure?: () => void;
  } = {},
): Promise<OwnedProcessTreeReport> {
  const closed = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ exitCode: code, signal }));
  });
  closed.catch(() => {});
  // Linux descendants can retain the leader's pipes after reparenting. Stop them
  // after leader exit and before waiting for close, which depends on those pipes.
  const exited = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ exitCode: code, signal }));
  });
  const completed: Promise<OwnedProcessTreeReport> = exited.then(
    (outcome) => ({ outcome }),
    (error) => ({ executionFailure: { kind: "start", error } }),
  );
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<OwnedProcessTreeReport>((resolve) => {
    onAbort = () =>
      resolve({
        executionFailure: { kind: "abort", error: options.signal?.reason ?? new Error("Command interrupted") },
      });
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
  });
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<OwnedProcessTreeReport>((resolve) => {
    if (options.timeoutMs !== undefined)
      timer = setTimeout(
        () => resolve({ executionFailure: { kind: "deadline", error: new Error("Command deadline exceeded") } }),
        options.timeoutMs,
      );
  });
  const report = await Promise.race([completed, interrupted, deadline]);
  clearTimeout(timer);
  try {
    const didFail = report.executionFailure ? report.executionFailure.kind !== "abort" : report.outcome?.exitCode !== 0;
    if (didFail) options.onExecutionFailure?.();
  } finally {
    try {
      await stopProcessTree(child, closed, options.cleanupTimeoutMs ?? 5000, options.forceAfterMs);
    } catch (error) {
      report.cleanupFailure = error;
    } finally {
      if (onAbort) options.signal?.removeEventListener("abort", onAbort);
    }
  }
  return report;
}
