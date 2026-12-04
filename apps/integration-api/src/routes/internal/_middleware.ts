import { defineMiddleware } from "@iam/api-core/core/define-config";
import type { GenericClientRuntimeDto } from "@iam/domain/client";
import type { createInternalAuthenticationHandler } from "@integration-api/middlewares/internal-client-authentication";

export function createInternalMiddlewares(handlers: {
  internalAuthenticationHandler: ReturnType<typeof createInternalAuthenticationHandler<GenericClientRuntimeDto>>;
}) {
  return defineMiddleware([handlers.internalAuthenticationHandler]);
}
