import { createRouter } from "@iam/api-core/core/create-router";
import type { UserHandlers } from "./user.handlers";
import * as routes from "./user.routes";

export function createUserRoute(handlers: UserHandlers) {
  return createRouter()
    .basePath("/users")
    .openapi(routes.userInfo, handlers.userInfo)
    .openapi(routes.usersSearchDsl, handlers.usersSearchDsl)
    .openapi(routes.contactRegister, handlers.contactRegister);
}
