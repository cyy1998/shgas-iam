import type { ObservabilityContext } from "@backend/platform/runtime/observability";
import { pickObservabilityContext } from "@backend/platform/runtime/observability";

export type AfterCommitTaskCallback = () => Promise<void> | void;

export interface AfterCommitTask {
  name: string;
  callback: AfterCommitTaskCallback;
}

export interface AfterCommitLoggerPort {
  warn: (obj: Record<string, unknown>, msg: string) => void;
}

export interface AfterCommitRegistrationPort {
  bestEffort: (name: string, callback: AfterCommitTaskCallback) => void;
}

export interface AfterCommitPort {
  afterCommit: AfterCommitRegistrationPort;
}

export function createAfterCommitPort(tasks: AfterCommitTask[]): AfterCommitPort {
  return {
    afterCommit: {
      bestEffort(name, callback) {
        tasks.push({ name, callback });
      },
    },
  };
}

export async function runAfterCommitTasks(
  tasks: readonly AfterCommitTask[],
  logger: AfterCommitLoggerPort,
  observability?: ObservabilityContext | null,
): Promise<void> {
  for (const task of tasks) {
    try {
      await task.callback();
    } catch (err) {
      logger.warn(
        { afterCommit: task.name, err, ...pickObservabilityContext(observability) },
        "best-effort afterCommit task failed",
      );
    }
  }
}
