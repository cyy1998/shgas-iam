import type { AppConfig, TierRouter } from "@backend/platform/http/core/define-config";
import type { AdminAuthenticationHandlers } from "./middlewares/authentication.handler";

export function createAdminAppConfig(options: {
  health: TierRouter;
  rpc: TierRouter;
  authenticate: AdminAuthenticationHandlers["adminAuthenticationHandler"];
}): AppConfig {
  return {
    openapi: false,
    tiers: [
      { name: "health", basePath: "/", title: "Admin API probes", router: options.health },
      {
        name: "rpc",
        basePath: "/rpc",
        title: "管理端RPC API",
        router: options.rpc,
        middlewares: [options.authenticate],
      },
    ],
  };
}
