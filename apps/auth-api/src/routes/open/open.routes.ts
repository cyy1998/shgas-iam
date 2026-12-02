import { VerificationCodeUsage } from "@auth-api/enums/verificationCode.usage";
import { createRoute, z } from "@hono/zod-openapi";
import { commonErrorResponses } from "@iam/api-core/core/openapi/helpers/common-error-responses";
import jsonContent from "@iam/api-core/core/openapi/helpers/json-content";
import jsonContentRequired from "@iam/api-core/core/openapi/helpers/json-content-required";
import createSuccessResponseSchema from "@iam/api-core/core/openapi/schemas/create-success-schema";
import {
  InternalErrorResponseSchema,
  StandardErrorResponseSchema,
} from "@iam/api-core/core/openapi/schemas/error-response-schema";
import { ApiErrorCode, PasswordResetResultSchema, PublicClientStatusDtoSchema, SMS_CODE_PATTERN } from "@iam/contracts";
import { HttpStatusCodes } from "@iam/contracts/http";
import { MaskedMobileSchema } from "./open.schema";

const routePrefix = "";
const tags = ["Authentication"];
const retryAfter = {
  "Retry-After": { schema: { type: "integer" as const, minimum: 1 }, description: "可重试前等待秒数" },
};

export const clientStatus = createRoute({
  method: "get",
  path: `${routePrefix}/client/status`,
  tags,
  request: {
    query: z.object({
      clientCode: z.string(),
    }),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(
      createSuccessResponseSchema(z.object(PublicClientStatusDtoSchema.shape).openapi("PublicClientStatus").nullable()),
      "应用信息",
    ),
  },
});

export const maskedMobile = createRoute({
  method: "get",
  path: `${routePrefix}/recovery/users/{username}/masked-mobile`,
  tags,
  request: {
    params: z.object({
      username: z
        .string()
        .transform((value, ctx) => {
          try {
            // Hono removes the outer URL encoding; decode the opaque username layer.
            return decodeURIComponent(value);
          } catch {
            ctx.addIssue({ code: "custom", message: "Invalid encoded username" });
            return z.NEVER;
          }
        })
        .openapi({
          description: "用户名先做百分号编码（包括点），再作为路径段进行 URL 编码，例如 . 使用 %252E",
        }),
    }),
    query: z.object({
      capToken: z.string().optional(),
    }),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(createSuccessResponseSchema(MaskedMobileSchema), "脱敏手机号"),
  },
});

export const codeSend = createRoute({
  method: "post",
  path: `${routePrefix}/sms/send`,
  tags,
  description: "公开发码仅用于短信登录和找回密码。找回密码时按用户名查找已绑定手机号。",
  request: {
    body: jsonContentRequired(
      z.object({
        phoneNumber: z.string().optional().openapi({ example: "13800001234", description: "短信登录的完整手机号" }),
        username: z.string().optional().openapi({ example: "zhangsan" }),
        usage: z.enum(Object.values(VerificationCodeUsage)).openapi({ example: "login" }),
        capToken: z.string().optional(),
      }),
      "发送短信验证码参数",
    ),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(createSuccessResponseSchema(z.boolean()), "短信发送结果"),
    [HttpStatusCodes.TOO_MANY_REQUESTS]: {
      ...jsonContent(StandardErrorResponseSchema, "短信请求触及来源限流、手机号冷却或发送配额"),
      headers: retryAfter,
    },
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: {
      ...jsonContent(
        z.union([
          StandardErrorResponseSchema.extend({ code: z.literal(ApiErrorCode.SmsSendFailed) }),
          InternalErrorResponseSchema,
        ]),
        "短信发送失败或服务器内部错误。发送失败时可能返回 Retry-After。",
      ),
      headers: retryAfter,
    },
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: {
      ...jsonContent(StandardErrorResponseSchema, "短信服务暂时不可用。发送结果待确认时返回 Retry-After。"),
      headers: retryAfter,
    },
  },
});

export const passwordReset = createRoute({
  method: "post",
  path: `${routePrefix}/recovery/password-reset`,
  tags,
  description: "同次提交六位验证码与新密码。密码更新提交后尝试撤销既有会话，响应同时报告撤销与审计结果。",
  request: {
    body: jsonContentRequired(
      z.object({
        username: z.string().openapi({ example: "138550" }),
        phoneNumber: z.string().optional().openapi({ example: "177****2865" }),
        code: z.string().openapi({ example: "012345", pattern: `^${SMS_CODE_PATTERN}$` }),
        newPassword: z.string().openapi({ example: "NewPassword123" }),
        capToken: z.string().optional(),
      }),
      "重置密码参数",
    ),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(
      createSuccessResponseSchema(z.object(PasswordResetResultSchema.shape)),
      "密码重置结果",
    ),
    [HttpStatusCodes.TOO_MANY_REQUESTS]: {
      ...jsonContent(StandardErrorResponseSchema, "找回密码尝试过于频繁"),
      headers: retryAfter,
    },
  },
});

export const capChallenge = createRoute({
  method: "post",
  path: `${routePrefix}/captcha/cap/{siteKey}/challenge`,
  tags,
  request: {
    params: z.object({
      siteKey: z.string(),
    }),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(
      z.object({
        challenge: z.object({
          c: z.number(),
          s: z.number(),
          d: z.number(),
        }),
        token: z.string().optional(),
        expires: z.number(),
      }),
      "Cap challenge",
    ),
  },
});

export const capRedeem = createRoute({
  method: "post",
  path: `${routePrefix}/captcha/cap/{siteKey}/redeem`,
  tags,
  request: {
    params: z.object({
      siteKey: z.string(),
    }),
    body: jsonContentRequired(
      z.object({
        token: z.string().optional(),
        solutions: z.array(z.number()).optional(),
      }),
      "Cap challenge solution",
    ),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(
      z.object({
        success: z.boolean(),
        message: z.string().optional(),
        token: z.string().optional(),
        expires: z.number().optional(),
      }),
      "Cap token redeem result",
    ),
  },
});
