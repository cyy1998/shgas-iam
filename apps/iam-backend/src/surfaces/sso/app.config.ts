import type { AppConfig, TierRouter } from "@backend/platform/http/core/define-config";

export function createSsoAppConfig(options: {
  nodeEnv: string;
  health: TierRouter;
  sso: TierRouter;
  oidc: TierRouter;
}): AppConfig {
  return {
    openapi: options.nodeEnv !== "production",
    tiers: [
      { name: "health", basePath: "/", title: "Health", router: options.health },
      { name: "sso", basePath: "/sso", title: "Custom SSO", router: options.sso },
      { name: "oidc", basePath: "/oidc", title: "OpenID Connect", router: options.oidc },
    ],
  };
}
