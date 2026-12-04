import { defineMiddleware } from "@backend/platform/http/core/define-config";
import type { AdminAuthenticationHandlers } from "@backend/surfaces/admin/middlewares/authentication.handler";
import type { MiddlewareHandler } from "hono";

export function createTrpcMiddlewares(
  handlers: Pick<AdminAuthenticationHandlers, "adminAuthenticationHandler">,
  adminAuthorizationContextHandler: MiddlewareHandler,
) {
  return defineMiddleware([handlers.adminAuthenticationHandler, adminAuthorizationContextHandler]);
}
