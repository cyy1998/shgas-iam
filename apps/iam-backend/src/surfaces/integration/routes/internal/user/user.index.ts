import { createRouter } from "@backend/platform/http/core/create-router";
import type { UserHandlers } from "./user.handlers";
import * as routes from "./user.routes";
import { UserDocumentSearchTransportRequest, UserDocumentSearchTransportRequestSchema } from "./user.schema";

export function createUserRoute(handlers: UserHandlers) {
  const router = createRouter().basePath("/users");
  // Keep the generic Filter AST in OpenAPI. The route validates and normalizes the actual request once.
  router.openAPIRegistry.register(UserDocumentSearchTransportRequest, UserDocumentSearchTransportRequestSchema);
  return router
    .openapi(routes.userInfo, handlers.userInfo)
    .openapi(routes.usersSearchDsl, handlers.usersSearchDsl)
    .openapi(routes.contactRegister, handlers.contactRegister);
}
