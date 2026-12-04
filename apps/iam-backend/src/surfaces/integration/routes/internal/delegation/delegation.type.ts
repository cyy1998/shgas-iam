import type { BaseRouteHandler } from "@backend/platform/http/types/lib";
import type * as routes from "./delegation.routes";

type RouteTypes = {
  [K in keyof typeof routes]: (typeof routes)[K];
};

export type DelegationRouteHandler<T extends keyof RouteTypes> = BaseRouteHandler<RouteTypes[T]>;
