import type { CreateUserDocumentWorkerModuleInput } from "@backend/documents/jobs/documents/user/worker-module";
import type Redis from "ioredis";
import type { Logger } from "pino";
import type { WorkerEnv } from "./env";

export type WorkerLogger = Pick<Logger, "debug" | "info" | "warn" | "error" | "child">;

export interface WorkerRuntime {
  db: CreateUserDocumentWorkerModuleInput["db"];
  env: WorkerEnv;
  logger: WorkerLogger;
  redis: Redis;
  clock: {
    now: () => number;
    nowDate: () => Date;
  };
}
