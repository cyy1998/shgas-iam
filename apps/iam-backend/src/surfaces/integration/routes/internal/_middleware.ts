import type { GenericClientRuntimeDto } from "@backend/directory/domain/client";
import { defineMiddleware } from "@backend/platform/http/core/define-config";
import type { createInternalAuthenticationHandler } from "@backend/surfaces/integration/middlewares/internal-client-authentication";

export function createInternalMiddlewares(handlers: {
  internalAuthenticationHandler: ReturnType<typeof createInternalAuthenticationHandler<GenericClientRuntimeDto>>;
}) {
  return defineMiddleware([handlers.internalAuthenticationHandler]);
}
