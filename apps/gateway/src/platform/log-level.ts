import { z } from "zod";

export const gatewayLogLevelSchema = z
  .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
  .default("info");
export type GatewayLogLevel = z.infer<typeof gatewayLogLevelSchema>;
