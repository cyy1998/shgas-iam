import type { AppConfig, TierRouter } from "@backend/platform/http/core/define-config";

export function createIntegrationAppConfig(router: TierRouter, nodeEnv: string): AppConfig {
  return {
    openapi: nodeEnv !== "production",
    tiers: [{ name: "integration", basePath: "/", title: "IAM Integration API", router }],
  };
}
