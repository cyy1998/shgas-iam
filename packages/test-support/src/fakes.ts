import { buildLoggerOptions } from "@iam/runtime/logger";
import pino, { type LoggerOptions } from "pino";

export function createMockLogger() {
  const calls: { level: number; args: unknown[] }[] = [];
  const logger = pino({
    level: "trace",
    hooks: {
      logMethod(args, _write, level) {
        calls.push({ level, args });
      },
    },
  });
  return { logger, calls };
}

export function createMemoryPinoLogger(options: LoggerOptions = {}) {
  const records: unknown[] = [];
  const logger = pino(
    { ...buildLoggerOptions({ nodeEnv: "test" }), ...options },
    {
      write(line) {
        records.push(JSON.parse(line));
      },
    },
  );
  return { logger, records };
}

export function createFakeClock(initialTime = Date.UTC(2026, 0, 1)) {
  let time = initialTime;
  return {
    now: () => time,
    nowDate: () => new Date(time),
    advance(milliseconds: number) {
      time += milliseconds;
    },
  };
}

export function createFakeRandom() {
  return {
    uuid: () => "00000000-0000-4000-8000-000000000001",
    password: (length = 8) => "Rand1234".repeat(Math.ceil(length / 8)).slice(0, length),
    integer: (min: number, _max: number) => min,
    bytes: (size: number) => new Uint8Array(size),
  };
}
