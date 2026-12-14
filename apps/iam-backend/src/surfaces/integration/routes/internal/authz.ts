import type { GenericClientRuntimeDto } from "@backend/directory/domain/client";
import { createRouter } from "@backend/platform/http/core/create-router";
import { commonErrorResponses } from "@backend/platform/http/core/openapi/helpers/common-error-responses";
import jsonContent from "@backend/platform/http/core/openapi/helpers/json-content";
import createSuccessResponseSchema from "@backend/platform/http/core/openapi/schemas/create-success-schema";
import { sensitiveNoStore } from "@backend/platform/http/http";
import { SystemLogEvent } from "@backend/platform/runtime/logger";
import { verifyInternalClient } from "@backend/surfaces/integration/middlewares/internal-client-authentication";
import { createRoute, z } from "@hono/zod-openapi";
import { HttpStatusCodes, ok } from "@iam/contracts-core/http";
import type { Logger } from "pino";

export const internalClientSecurity = [{ InternalApiSecret: [] }];

type GatewayClientInfo = Pick<GenericClientRuntimeDto, "clientCode" | "clientName"> & { version: 1 };

function encodeGatewayClientInfo({ clientCode, clientName }: GenericClientRuntimeDto) {
  const identity: GatewayClientInfo = { version: 1, clientCode, clientName };
  return Buffer.from(JSON.stringify(identity), "utf8").toString("base64");
}

const internalAuthz = createRoute({
  middleware: [sensitiveNoStore],
  method: "get",
  path: "/authz",
  tags: ["Internal/Authz"],
  security: internalClientSecurity,
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: {
      ...jsonContent(createSuccessResponseSchema(z.boolean()), "准许"),
      headers: {
        "X-Client-Info": {
          description: "已认证调用方的 UTF-8 JSON（version: 1、clientCode、clientName），使用标准 Base64 编码",
          schema: { type: "string" },
        },
      },
    },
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
    let clientCode: string | undefined;
    try {
      const client = await verifyInternalClient(c, { getClientBySecret });
      clientCode = client.clientCode;
      c.header("X-Client-Info", encodeGatewayClientInfo(client));
      return c.json(ok(true), HttpStatusCodes.OK);
    } finally {
      logger.info(
        {
          event: SystemLogEvent.InternalAuthzChecked,
          requestId: c.get("requestId"),
          sourceIp: c.req.header("IP-Chain"),
          hasClientSecret: c.req.header("apikey") !== undefined,
          clientCode,
        },
        "internal authorization checked",
      );
    }
  });
}
