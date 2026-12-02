import { createRoute, z } from "@hono/zod-openapi";
import { commonErrorResponses } from "@iam/api-core/core/openapi/helpers/common-error-responses";
import jsonContent from "@iam/api-core/core/openapi/helpers/json-content";
import jsonContentRequired from "@iam/api-core/core/openapi/helpers/json-content-required";
import createSuccessResponseSchema from "@iam/api-core/core/openapi/schemas/create-success-schema";
import {
  InternalErrorResponseSchema,
  StandardErrorResponseSchema,
} from "@iam/api-core/core/openapi/schemas/error-response-schema";
import {
  CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_SCHEME,
  CustomSsoDeliveryRequestHeadersSchema,
} from "@iam/api-core/http/custom-sso-delivery-openapi";
import { ApiErrorCode, SMS_CODE_REGEX } from "@iam/contracts";
import { HttpStatusCodes } from "@iam/contracts/http";

const routePrefix = "";
const tags = ["Account"];
const rootSessionSecurity: Record<string, string[]>[] = [
  { IamRootSessionCookie: [] },
  { IamRootSessionAuthorization: [] },
];
const rootSessionDescription = "Requires Client: iam and a valid IAM root UserSession.";
const rootSessionHeaders = z.object({
  Client: z.literal("iam").openapi({ param: { description: "IAM 根会话的 Client" } }),
});
const mobileInput = z.object({
  phoneNumber: z.string().openapi({ example: "17721462865" }),
});
const retryAfterHeader = { "Retry-After": { schema: { type: "integer" as const, minimum: 1 } } };

export const passwordChange = createRoute({
  method: "post",
  path: `${routePrefix}/password`,
  tags,
  security: [{ [CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_SCHEME]: [] }],
  description: "Requires the encoded Client header and a valid global or Custom SSO session.",
  request: {
    headers: CustomSsoDeliveryRequestHeadersSchema,
    body: jsonContentRequired(
      z.object({
        oldPassword: z.string().openapi({ example: "1234" }),
        newPassword: z.string().openapi({ example: "1234" }),
      }),
      "更换密码请求参数",
    ),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(createSuccessResponseSchema(z.boolean()), "密码更换成功"),
  },
});

export const mobileSet = createRoute({
  method: "post",
  path: `${routePrefix}/mobile`,
  tags,
  security: rootSessionSecurity,
  description: rootSessionDescription,
  request: {
    headers: rootSessionHeaders,
    body: jsonContentRequired(
      mobileInput.extend({
        code: z.string().regex(SMS_CODE_REGEX).openapi({ pattern: SMS_CODE_REGEX.source, example: "004217" }),
      }),
      "移动电话设置请求参数",
    ),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(createSuccessResponseSchema(z.boolean()), "移动电话设置成功"),
  },
});

export const mobileSendCode = createRoute({
  method: "post",
  path: `${routePrefix}/mobile/send-code`,
  tags,
  security: rootSessionSecurity,
  description: rootSessionDescription,
  request: {
    headers: rootSessionHeaders,
    body: jsonContentRequired(mobileInput, "绑定或更换手机号发码参数"),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(
      createSuccessResponseSchema(z.object({ retryAfterSeconds: z.int().nonnegative() })),
      "短信发送成功及剩余冷却秒数",
    ),
    [HttpStatusCodes.TOO_MANY_REQUESTS]: {
      ...jsonContent(StandardErrorResponseSchema, "短信发送冷却中或达到发送限额"),
      headers: retryAfterHeader,
    },
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: {
      ...jsonContent(
        z.union([
          StandardErrorResponseSchema.extend({ code: z.literal(ApiErrorCode.SmsSendFailed) }),
          InternalErrorResponseSchema,
        ]),
        "短信发送失败或服务器内部错误",
      ),
      headers: retryAfterHeader,
    },
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: {
      ...jsonContent(StandardErrorResponseSchema, "短信服务暂不可用或发送结果待确认"),
      headers: retryAfterHeader,
    },
  },
});
