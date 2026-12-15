import { createRouter } from "@backend/platform/http/core/create-router";
import type { OpenHandlers } from "./open.handlers";
import * as routes from "./open.routes";
import type { OpenBindings } from "./open.type";

export function createOpenRoute(handlers: OpenHandlers) {
  return createRouter<OpenBindings>()
    .openapi(routes.capabilities, handlers.capabilities)
    .openapi(routes.loginCredentialKey, handlers.loginCredentialKey)
    .openapi(routes.clientStatus, handlers.clientStatus)
    .openapi(routes.capChallenge, handlers.capChallenge)
    .openapi(routes.capRedeem, handlers.capRedeem)
    .openapi(routes.maskedMobile, handlers.maskedMobile)
    .openapi(routes.codeSend, handlers.codeSend)
    .openapi(routes.passwordReset, handlers.passwordReset);
}
