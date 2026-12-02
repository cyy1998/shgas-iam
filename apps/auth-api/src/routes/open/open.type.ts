import type { RouteHandler } from "@hono/zod-openapi";
import type { BaseBindings } from "@iam/api-core/types";
import type * as routes from "./open.routes";

type RouteTypes = {
  [K in keyof typeof routes]: (typeof routes)[K];
};

export type OpenBindings = BaseBindings & { Bindings: { peerIp?: string } };
export type OpenRouteHandler<T extends keyof RouteTypes> = RouteHandler<RouteTypes[T], OpenBindings>;
