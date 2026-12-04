import type { AdminAuthenticationHandlers } from "@admin-api/middlewares/authentication.handler";
import { createTrpcMiddlewares } from "@admin-api/routes/trpc/_middleware";
import { createAdminAuthorizationContextHandler } from "@admin-api/services/admin-authorization/admin-authorization.context";
import type { AdminAuthorizationPolicy } from "@admin-api/services/admin-authorization/admin-authorization.policy";
import type { CreateAppOptions } from "@iam/api-core/core/create-app";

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
