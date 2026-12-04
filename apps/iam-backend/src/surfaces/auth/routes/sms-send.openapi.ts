import jsonContent from "@backend/platform/http/core/openapi/helpers/json-content";
import {
  InternalErrorResponseSchema,
  StandardErrorResponseSchema,
} from "@backend/platform/http/core/openapi/schemas/error-response-schema";
import { z } from "@hono/zod-openapi";
import { AuthErrorCode } from "@iam/contracts-auth";
import { HttpStatusCodes } from "@iam/contracts-core/http";

export const retryAfter = {
  "Retry-After": { schema: { type: "integer" as const, minimum: 1 }, description: "可重试前等待秒数" },
};

export const smsSendErrors = {
  [HttpStatusCodes.TOO_MANY_REQUESTS]: {
    ...jsonContent(StandardErrorResponseSchema, "短信请求触及来源或主体限流"),
    headers: retryAfter,
  },
  [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(InternalErrorResponseSchema, "服务器内部错误"),
  [HttpStatusCodes.SERVICE_UNAVAILABLE]: jsonContent(StandardErrorResponseSchema, "短信服务暂时不可用"),
};

export const bindingSmsSendErrors = {
  ...smsSendErrors,
  [HttpStatusCodes.TOO_MANY_REQUESTS]: {
    ...smsSendErrors[HttpStatusCodes.TOO_MANY_REQUESTS],
    description: "短信请求触及来源或主体限流、手机号冷却或发送配额",
  },
  [HttpStatusCodes.INTERNAL_SERVER_ERROR]: {
    ...jsonContent(
      z.union([
        StandardErrorResponseSchema.extend({ code: z.literal(AuthErrorCode.SmsSendFailed) }),
        InternalErrorResponseSchema,
      ]),
      "短信发送失败或服务器内部错误。网关发送失败时可能返回 Retry-After。",
    ),
    headers: retryAfter,
  },
  [HttpStatusCodes.SERVICE_UNAVAILABLE]: {
    ...smsSendErrors[HttpStatusCodes.SERVICE_UNAVAILABLE],
    description: "短信服务暂时不可用。发送结果待确认时返回 Retry-After。",
    headers: retryAfter,
  },
};
