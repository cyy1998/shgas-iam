import type Redis from "ioredis";
import type { Logger } from "pino";
import type { WorkerEnv } from "./env";

export type WorkerLogger = Pick<Logger, "debug" | "info" | "warn" | "error" | "child">;

export interface WorkerRuntime {
  env: WorkerEnv;
  logger: WorkerLogger;
  redis: Redis;
  clock: {
    now: () => number;
    nowDate: () => Date;
  };
  config: {
    redis: WorkerEnv["redis"];
    userDocument: WorkerEnv["userDocument"];
    organizationDocument: WorkerEnv["organizationDocument"];
  };
}
