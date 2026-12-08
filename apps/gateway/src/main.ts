import { type GatewayEnv, parseGatewayEnv } from "./env";
import { EnvConfigurationError } from "./lib/env-schema";
import { createGatewayLogger } from "./lib/gateway-logger";
import { startGatewayRuntime } from "./runtime";

let env: GatewayEnv | undefined;

try {
  env = parseGatewayEnv();
  const runtime = await startGatewayRuntime(env);
  const { logger } = runtime;
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    logger.info({ event: "gateway_stopping" }, "Gateway API stopping");
    try {
      await runtime.close();
      logger.info({ event: "gateway_stopped" }, "Gateway API stopped");
      process.exit(0);
    } catch {
      logger.error(
        { event: "gateway_shutdown_failed" },
        "Gateway shutdown failed; inspect remote configuration before restarting",
      );
      process.exit(1);
    }
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  logger.info({ event: "gateway_started", port: runtime.port }, "Gateway API started");
} catch (error) {
  createGatewayLogger(env && { level: env.logLevel }).error(
    { event: "gateway_startup_failed" },
    error instanceof EnvConfigurationError
      ? error.message
      : "Gateway startup failed; check startup configuration and listener availability",
  );
  process.exit(1);
}
