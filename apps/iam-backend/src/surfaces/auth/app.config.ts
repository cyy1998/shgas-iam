import type { AppConfig, TierRouter } from "@backend/platform/http/core/define-config";

export function createAuthAppConfig(options: {
  nodeEnv: string;
  health: TierRouter;
  auth: TierRouter;
  sso: TierRouter;
}): AppConfig {
  return {
    openapi: options.nodeEnv !== "production",
    tiers: [
      { name: "health", basePath: "/", title: "Auth API probes", router: options.health },
      { name: "auth", basePath: "/auth", title: "身份认证与账号自助", router: options.auth },
      { name: "sso", basePath: "/sso", title: "第三方登录回调", router: options.sso },
    ],
  };
}
