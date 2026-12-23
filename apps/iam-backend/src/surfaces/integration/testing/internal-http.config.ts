import type { AppConfig, TierRouter } from "@backend/platform/http/core/define-config";
import type { MiddlewareHandler } from "hono";

export function createInternalHttpConfig(router: TierRouter, middlewares: MiddlewareHandler[]): AppConfig {
  return {
    openapi: true,
    tiers: [{ name: "internal", basePath: "/internal", title: "内部API", router, middlewares }],
  };
}
