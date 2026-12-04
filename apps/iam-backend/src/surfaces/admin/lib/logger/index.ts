import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import env from "@backend/surfaces/admin/runtime-env";

export const logger = createLogger({
  nodeEnv: env.nodeEnv,
  logLevel: env.log.level,
  logFormat: env.log.format,
  sourceApp: LoggerSourceApp.AdminApi,
});
