import { defineMiddleware } from "@backend/platform/http/core/define-config";
import type { AdminAuthenticationHandlers } from "@backend/surfaces/admin/middlewares/authentication.handler";

export function createTrpcMiddlewares(handlers: Pick<AdminAuthenticationHandlers, "adminAuthenticationHandler">) {
  return defineMiddleware([handlers.adminAuthenticationHandler]);
}
