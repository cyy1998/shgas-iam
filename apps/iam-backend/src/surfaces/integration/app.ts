import createApp from "@backend/platform/http/core/create-app";
import appConfig from "@backend/surfaces/integration/app.config";
import { type CreateIntegrationApiCompositionOptions, createIntegrationApiComposition } from "./composition";
import { describeDirectoryReadError, redactDirectoryLogPath } from "./routes/internal/_directory-read-diagnostic";

export async function createIntegrationApiApp(options: CreateIntegrationApiCompositionOptions = {}) {
  const { env, logger, routes, close } = await createIntegrationApiComposition(options);
  try {
    const app = createApp(appConfig, {
      env,
      logger,
      routes,
      middlewares: {},
      redactLogPath: redactDirectoryLogPath,
      describeHandledError: describeDirectoryReadError,
    });
    return { app, close, port: env.port, hostname: env.hostname, logger };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Integration API app initialization and cleanup failed");
    }
    throw error;
  }
}
