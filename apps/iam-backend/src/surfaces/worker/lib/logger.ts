import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import loadWorkerEnv from "@backend/surfaces/worker/env";

const env = loadWorkerEnv();

export const logger = createLogger({
  nodeEnv: env.nodeEnv,
  logLevel: env.log.level,
  logFormat: env.log.format,
  extraRedactPaths: env.log.extraRedactPaths,
  sourceApp: LoggerSourceApp.Worker,
});
