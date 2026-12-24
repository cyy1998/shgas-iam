import { commonErrorResponses } from "@backend/platform/http/core/openapi/helpers/common-error-responses";
import jsonContent from "@backend/platform/http/core/openapi/helpers/json-content";
import jsonContentRequired from "@backend/platform/http/core/openapi/helpers/json-content-required";
import createSuccessResponseSchema from "@backend/platform/http/core/openapi/schemas/create-success-schema";
import { sensitiveNoStore } from "@backend/platform/http/http";
import { createRoute, z } from "@hono/zod-openapi";
import {
  ContinuationHandleSchema,
  LoginResultSchema,
  MobileLoginResultSchema,
  SMS_CODE_REGEX,
} from "@iam/contracts-auth";
import { HttpStatusCodes } from "@iam/contracts-core/http";

const loginHandles = z
  .object({
    protocol: z.enum(["oidc", "custom_sso"]).optional(),
    oidcReturn: ContinuationHandleSchema.optional(),
    ssoReturn: ContinuationHandleSchema.optional(),
  })
  .refine(({ protocol, oidcReturn, ssoReturn }) => {
    if (oidcReturn && ssoReturn) return false;
    if (protocol === "oidc") return Boolean(oidcReturn);
    if (protocol === "custom_sso") return Boolean(ssoReturn);
    return true;
  }, "登录请求无效");

export type LoginHandles = Pick<z.infer<typeof loginHandles>, "oidcReturn" | "ssoReturn">;

const routePrefix = "";
const tags = ["Auth"];

export const loginPassword = createRoute({
  middleware: [sensitiveNoStore],
  method: "post",
  path: `${routePrefix}/login/password`,
  tags,
  request: {
    body: jsonContentRequired(
      loginHandles.safeExtend({
        credential: z.string().openapi({
          example: "iam-login-v1.eyJ2IjoxLCJhbGciOiJT...",
        }),
        capToken: z.string().optional(),
      }),
      "用户名密码登录参数",
    ),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(createSuccessResponseSchema(LoginResultSchema), "登录成功"),
  },
});

export const loginMobile = createRoute({
  middleware: [sensitiveNoStore],
  method: "post",
  path: `${routePrefix}/login/mobile`,
  tags,
  request: {
    body: jsonContentRequired(
      loginHandles.safeExtend({
        phoneNumber: z.string().openapi({ example: "17721462865" }),
        code: z.string().regex(SMS_CODE_REGEX, "请输入 6 位数字验证码").openapi({ example: "001234" }),
        capToken: z.string().optional(),
      }),
      "手机登录参数",
    ),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(createSuccessResponseSchema(MobileLoginResultSchema), "登录成功"),
  },
});
