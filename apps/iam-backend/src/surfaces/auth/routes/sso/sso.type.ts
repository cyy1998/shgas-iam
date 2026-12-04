import type { BaseRouteHandler } from "@backend/platform/http/types/lib";
import type * as routes from "./sso.routes";

type RouteTypes = {
  [K in keyof typeof routes]: (typeof routes)[K];
};

export type SsoRouteHandler<T extends keyof RouteTypes> = BaseRouteHandler<RouteTypes[T]>;
