import { createRouter } from "@backend/platform/http/core/create-router";
import { commonErrorResponses } from "@backend/platform/http/core/openapi/helpers/common-error-responses";
import jsonContent from "@backend/platform/http/core/openapi/helpers/json-content";
import jsonContentRequired from "@backend/platform/http/core/openapi/helpers/json-content-required";
import createSuccessResponseSchema from "@backend/platform/http/core/openapi/schemas/create-success-schema";
import { StandardErrorResponseSchema } from "@backend/platform/http/core/openapi/schemas/error-response-schema";
import { sensitiveNoStore } from "@backend/platform/http/http";
import { createRoute, z } from "@hono/zod-openapi";
import {
  AuthCapabilitiesSchema,
  IMAGE_CAPTCHA_PROOF_HEADER,
  IMAGE_CAPTCHA_TICKET_HEADER,
  PasswordResetResultSchema,
  PublicSmsUsageSchema,
  SMS_CODE_PATTERN,
  SmsSendResultSchema,
} from "@iam/contracts-auth";
import { PublicClientStatusDtoSchema } from "@iam/contracts-core";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import { retryAfter, smsSendErrors } from "../sms-send.openapi";
import type { OpenHandlers } from "./open.handlers";
import type { OpenBindings } from "./open.type";

const MaskedMobileSchema = z
  .object({
    mobile: z.string().nullable().openapi({
      example: "138****1234",
      description: "脱敏手机号，仅用于展示",
    }),
  })
  .openapi("MaskedMobile");

const routePrefix = "";
const tags = ["Authentication"];
const humanVerificationHeaders = z.object({
  [IMAGE_CAPTCHA_PROOF_HEADER]: z
    .string()
    .optional()
    .openapi({
      param: { description: "图片验证码答对后取得的单次证明，用于重试原操作" },
    }),
});
const humanVerificationBadRequest = {
  ...jsonContent(StandardErrorResponseSchema, "请求参数错误或需要人机校验"),
  headers: {
    [IMAGE_CAPTCHA_TICKET_HEADER]: {
      schema: { type: "string" as const },
      description: "需要图片验证码时返回，用于获取同源图片挑战",
    },
  },
};

export const capabilities = createRoute({
  method: "get",
  path: `${routePrefix}/capabilities`,
  middleware: [sensitiveNoStore],
  tags,
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      createSuccessResponseSchema(z.object(AuthCapabilitiesSchema.shape).openapi("AuthCapabilities")),
      "登录能力",
    ),
  },
});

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
  middleware: [sensitiveNoStore],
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
  middleware: [sensitiveNoStore],
  method: "post",
  path: `${routePrefix}/sms/send`,
  tags,
  description: "公开发码仅用于短信登录和找回密码。统一受理结果与等待时间。找回密码时按用户名查找已绑定手机号。",
  request: {
    headers: humanVerificationHeaders,
    body: jsonContentRequired(
      z.object({
        phoneNumber: z.string().optional().openapi({ example: "13800001234", description: "短信登录的完整手机号" }),
        username: z.string().optional().openapi({ example: "zhangsan" }),
        usage: z.enum(PublicSmsUsageSchema.options).openapi({ example: "login" }),
        capToken: z.string().optional(),
      }),
      "发送短信验证码参数",
    ),
  },
  responses: {
    ...commonErrorResponses,
    ...smsSendErrors,
    [HttpStatusCodes.BAD_REQUEST]: humanVerificationBadRequest,
    [HttpStatusCodes.OK]: jsonContent(createSuccessResponseSchema(SmsSendResultSchema), "受理结果及再次请求前等待秒数"),
  },
});

export const passwordReset = createRoute({
  middleware: [sensitiveNoStore],
  method: "post",
  path: `${routePrefix}/recovery/password-reset`,
  tags,
  description: "同次提交六位验证码与新密码。密码更新提交后尝试撤销既有会话，响应同时报告撤销与审计结果。",
  request: {
    headers: humanVerificationHeaders,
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
    [HttpStatusCodes.BAD_REQUEST]: humanVerificationBadRequest,
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: jsonContent(StandardErrorResponseSchema, "账号恢复服务暂时不可用"),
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
  middleware: [sensitiveNoStore],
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
  middleware: [sensitiveNoStore],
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

export function createOpenRoute(handlers: OpenHandlers) {
  return createRouter<OpenBindings>()
    .openapi(capabilities, handlers.capabilities)
    .openapi(clientStatus, handlers.clientStatus)
    .openapi(capChallenge, handlers.capChallenge)
    .openapi(capRedeem, handlers.capRedeem)
    .openapi(maskedMobile, handlers.maskedMobile)
    .openapi(codeSend, handlers.codeSend)
    .openapi(passwordReset, handlers.passwordReset);
}
