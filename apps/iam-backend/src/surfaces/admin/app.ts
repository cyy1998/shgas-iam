import createApp from "@backend/platform/http/core/create-app";
import appConfig from "@backend/surfaces/admin/app.config";
import { createAdminApiComposition } from "./composition";
import { logger } from "./lib/logger";
import env from "./runtime-env";

const composition = await createAdminApiComposition({ env, logger });
export const closeAdminApi = composition.close;
export const adminApiLogger = composition.logger;

const app = await Promise.resolve()
  .then(() =>
    createApp(appConfig, {
      env,
      logger,
      routes: composition.routes,
      middlewares: composition.middlewares,
    }),
  )
  .catch(async (error: unknown) => {
    try {
      await closeAdminApi();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Admin API app initialization and cleanup failed");
    }
    throw error;
  });

export type AdminApiAppType = typeof app;
export default app;
