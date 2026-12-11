import type { BaseBindings } from "@backend/platform/http/types/lib";
import type { RouteHandler } from "@hono/zod-openapi";
import type * as routes from "./open.routes";

type RouteTypes = {
  [K in Exclude<keyof typeof routes, "createOpenRoute">]: (typeof routes)[K];
};

export type OpenBindings = BaseBindings & { Bindings: { peerIp?: string } };
export type OpenRouteHandler<T extends keyof RouteTypes> = RouteHandler<RouteTypes[T], OpenBindings>;
