import type { Logger } from "pino";

export type WorkerLogger = Pick<Logger, "debug" | "info" | "warn" | "error" | "child">;
