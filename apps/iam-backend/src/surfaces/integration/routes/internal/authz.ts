import type { GenericClientRuntimeDto } from "@backend/directory/domain/client";
import { createRouter } from "@backend/platform/http/core/create-router";
import { commonErrorResponses } from "@backend/platform/http/core/openapi/helpers/common-error-responses";
import jsonContent from "@backend/platform/http/core/openapi/helpers/json-content";
import createSuccessResponseSchema from "@backend/platform/http/core/openapi/schemas/create-success-schema";
import { SystemLogEvent } from "@backend/platform/runtime/logger";
import { verifyInternalClient } from "@backend/surfaces/integration/middlewares/internal-client-authentication";
import { createRoute, z } from "@hono/zod-openapi";
import { HttpStatusCodes, ok } from "@iam/contracts-core/http";
import type { Logger } from "pino";

export const internalClientSecurity = [{ InternalApiSecret: [] }];

const internalAuthz = createRoute({
  method: "get",
  path: "/authz",
  tags: ["Internal/Authz"],
  security: internalClientSecurity,
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(createSuccessResponseSchema(z.boolean()), "准许"),
  },
});

export function createInternalAuthzRoute(
  getClientBySecret: (secret: string) => Promise<GenericClientRuntimeDto | null>,
  logger: Pick<Logger, "info">,
) {
  const router = createRouter().basePath("/internal");
  router.openAPIRegistry.registerComponent("securitySchemes", "InternalApiSecret", {
    type: "apiKey",
    in: "header",
    name: "apikey",
  });
  return router.openapi(internalAuthz, async (c) => {
    logger.info(
      {
        event: SystemLogEvent.InternalAuthzChecked,
        requestId: c.get("requestId"),
        sourceIp: c.req.header("IP-Chain"),
        hasClientSecret: c.req.header("apikey") !== undefined,
      },
      "internal authorization checked",
    );
    await verifyInternalClient(c, { getClientBySecret });
    return c.json(ok(true), HttpStatusCodes.OK);
  });
}
