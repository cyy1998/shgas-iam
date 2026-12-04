import type { CreateAppOptions } from "@backend/platform/http/core/create-app";
import type { AdminAuthenticationHandlers } from "@backend/surfaces/admin/middlewares/authentication.handler";
import { createTrpcMiddlewares } from "@backend/surfaces/admin/routes/trpc/_middleware";
import { createAdminAuthorizationContextHandler } from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.context";
import type { AdminAuthorizationPolicy } from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.policy";

export function createAdminApiMiddlewares(
  authentication: AdminAuthenticationHandlers,
  authorizationPolicy: AdminAuthorizationPolicy,
): CreateAppOptions["middlewares"] {
  return {
    "./src/routes/trpc/_middleware.ts": {
      default: createTrpcMiddlewares(authentication, createAdminAuthorizationContextHandler(authorizationPolicy)),
    },
  };
}
