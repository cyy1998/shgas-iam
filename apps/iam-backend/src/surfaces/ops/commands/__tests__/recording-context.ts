import { EventEmitter } from "node:events";
import { buildLoggerOptions } from "@backend/platform/runtime/logger";
import pino from "pino";
import type { CommandContext } from "../../command-context";

export function createRecordingContext(env: NodeJS.ProcessEnv = {}) {
  const stderrLines: string[] = [];
  const stdoutLines: string[] = [];
  const events = new EventEmitter();
  const stdout = {
    write(message: string) {
      stdoutLines.push(message);
    },
  };
  const context: CommandContext = {
    env,
    stdout,
    stderr: {
      write(message) {
        stderrLines.push(message);
      },
    },
    logger: (config) => pino(buildLoggerOptions(config), stdout),
    once: events.once.bind(events),
    off: events.off.bind(events),
  };
  return { ...context, stderrLines, stdoutLines };
}
