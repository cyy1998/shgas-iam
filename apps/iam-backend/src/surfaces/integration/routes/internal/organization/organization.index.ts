import { createRouter } from "@backend/platform/http/core/create-router";
import type { OrganizationHandlers } from "./organization.handlers";
import * as routes from "./organization.routes";
import {
  OrganizationDocumentTransportRequest,
  OrganizationDocumentTransportRequestSchema,
} from "./organization.schema";

export function createOrganizationRoute(handlers: OrganizationHandlers) {
  const router = createRouter().basePath("/organizations");
  router.openAPIRegistry.register(OrganizationDocumentTransportRequest, OrganizationDocumentTransportRequestSchema);
  return router
    .openapi(routes.organizationsSearchDsl, handlers.organizationsSearchDsl)
    .openapi(routes.organizationGetByCode, handlers.organizationGetByCode)
    .openapi(routes.organizationUpdate, handlers.organizationUpdate)
    .openapi(routes.purveyorRegister, handlers.purveyorRegister);
}
