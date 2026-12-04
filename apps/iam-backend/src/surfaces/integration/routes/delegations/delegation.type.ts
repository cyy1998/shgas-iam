import type { PublicBindings } from "@backend/platform/http/types/lib";
import type { RouteConfig, RouteHandler } from "@hono/zod-openapi";
import type * as routes from "./delegation.routes";

export type PublicDelegationRouteHandler<T extends keyof typeof routes> = (typeof routes)[T] extends RouteConfig
  ? RouteHandler<(typeof routes)[T], PublicBindings>
  : never;
