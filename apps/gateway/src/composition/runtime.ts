import { type GatewayEnv, parseGatewayEnv } from "../platform/env";
import { EnvConfigurationError } from "../platform/env-schema";
import { createGatewayLogger } from "../platform/gateway-logger";
import { createGatewayComposition } from "./index";

async function startGatewayRuntime(env: GatewayEnv) {
  const composition = createGatewayComposition(env);
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      hostname: env.hostname,
      port: env.port,
      development: false,
      idleTimeout: 0,
      // The HTTP adapter enforces the configured (at most 16 MiB) bound while
      // streaming. Keep the transport ceiling higher so it can return the envelope.
      maxRequestBodySize: 128 * 1024 * 1024,
      fetch: composition.app.fetch,
    });
  } catch (error) {
    await composition.close();
    throw error;
  }
  let closing: Promise<void> | undefined;
  return {
    port: server.port,
    logger: composition.logger,
    close() {
      composition.lifecycle.beginShutdown();
      closing ??= (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.all([server.stop(false), composition.close()]),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(
                () => reject(new Error("Gateway shutdown deadline exceeded; operation outcome may be unknown")),
                env.shutdownTimeoutMs,
              );
            }),
          ]);
        } catch (error) {
          await server.stop(true);
          throw error;
        } finally {
          clearTimeout(timer);
        }
      })();
      return closing;
    },
  };
}

export async function runGateway() {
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
}
