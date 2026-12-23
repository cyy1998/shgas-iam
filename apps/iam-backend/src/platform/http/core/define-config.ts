import type { OpenAPIHono } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import type { BaseBindings } from "../types/lib";

export type TierRouter = OpenAPIHono<BaseBindings>;

export type TierConfig = {
  name: string;
  title: string;
  basePath: `/${string}`;
  router: TierRouter;
  middlewares?: readonly MiddlewareHandler[];
};

export type AppConfig = {
  openapi: boolean;
  tiers: readonly TierConfig[];
};
