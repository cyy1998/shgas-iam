import createApp from "@backend/platform/http/core/create-app";
import appConfig from "@backend/surfaces/auth/app.config";
import { type CreateAuthApiCompositionOptions, createAuthApiComposition } from "./composition";
import { getWechatLoginLogPath } from "./routes/sso/wechat-login-log-path";

export async function createAuthApiApp(options: CreateAuthApiCompositionOptions = {}) {
  const composition = await createAuthApiComposition(options);
  const app = createApp(appConfig, {
    env: composition.env,
    logger: composition.logger,
    redactLogPath: (path) => (path === "/auth/recovery/password-reset" ? path : getWechatLoginLogPath(path)),
    routes: composition.routes,
    middlewares: {},
  });
  return {
    app,
    close: composition.close,
    port: composition.env.port,
    hostname: composition.env.hostname,
    logger: composition.logger,
  };
}

export type AppType = Awaited<ReturnType<typeof createAuthApiApp>>["app"];
