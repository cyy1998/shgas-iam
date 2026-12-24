import { commonErrorResponses } from "@backend/platform/http/core/openapi/helpers/common-error-responses";
import jsonContent from "@backend/platform/http/core/openapi/helpers/json-content";
import createSuccessResponseSchema from "@backend/platform/http/core/openapi/schemas/create-success-schema";
import { StandardErrorResponseSchema } from "@backend/platform/http/core/openapi/schemas/error-response-schema";
import { sensitiveNoStore } from "@backend/platform/http/http";
import {
  CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_SCHEME,
  CustomSsoDeliveryRequestHeadersSchema,
  GatewayAuthzRequestHeadersSchema,
} from "@backend/platform/http/http/custom-sso-delivery.openapi";
import { createRoute, z } from "@hono/zod-openapi";
import { AuthErrorCode, ContinuationHandleSchema } from "@iam/contracts-auth";
import { ClientCodeSchema } from "@iam/contracts-core";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import { createCustomSsoUnavailableResponse } from "./custom-sso-retryable.openapi";
import { CustomSsoSubjectProjectionSchema } from "./custom-sso-subject.schema";
import {
  LoginPageGuardResultSchema,
  SSOMetaInfoSchema,
  SsoTokenRefreshResultSchema,
  SsoTokenResultSchema,
} from "./sso.schema";
import { CUSTOM_SSO_BASIC_SECURITY_SCHEME } from "./sso.security";

const routePrefix = "";
const tags = ["SSO"];
const CustomSsoClientCodeSchema = ClientCodeSchema.meta({
  description: "Client Code",
  example: "tender",
});
const customSsoUnavailableResponse = createCustomSsoUnavailableResponse(
  "Subject Access 或 Client Subject Projection 暂时不可用",
);
const tokenUnauthorizedResponse = {
  ...commonErrorResponses[HttpStatusCodes.UNAUTHORIZED],
  headers: {
    "WWW-Authenticate": {
      description: "Basic 客户端认证失败时返回",
      schema: { type: "string", example: 'Basic realm="Custom SSO"' },
    },
  },
} as const;

export const endpointsConfiguration = createRoute({
  method: "get",
  path: `${routePrefix}/.well-known/authentication-configuration`,
  tags,
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(createSuccessResponseSchema(SSOMetaInfoSchema), "单点登录端点信息"),
  },
});

export const token = createRoute({
  method: "post",
  path: `${routePrefix}/token`,
  tags,
  description:
    "暂态失败、内部失败或结果未知后放弃旧 Code，重新授权；有效根会话通常可续接。参数、Client 认证或配置错误须先修正。",
  security: [{ [CUSTOM_SSO_BASIC_SECURITY_SCHEME]: [] }],
  request: {
    body: {
      content: {
        "application/x-www-form-urlencoded": {
          schema: z
            .object({
              code: z.string().min(1).openapi({ example: "dw98qr3hoi2hn" }),
              redirect_uri: z.url().openapi({
                example: "https://client.example.com/protected-page",
              }),
              code_verifier: z.string().optional(),
            })
            .strict(),
        },
      },
      required: true,
    },
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.UNAUTHORIZED]: tokenUnauthorizedResponse,
    [HttpStatusCodes.OK]: jsonContent(
      createSuccessResponseSchema(SsoTokenResultSchema),
      "Independent credential 与受控主体投影",
    ),
    [HttpStatusCodes.TOO_MANY_REQUESTS]: {
      ...jsonContent(
        StandardErrorResponseSchema.extend({ code: z.literal(AuthErrorCode.SsoClientAuthRateLimited) }),
        "该 Client Code 与来源 IP 的客户端认证失败次数达到上限。授权码尚未进入兑换。",
      ),
      headers: {
        "Retry-After": { description: "可重试前等待的秒数", schema: { type: "integer", minimum: 1 } },
      },
    },
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: createCustomSsoUnavailableResponse(
      "限流或兑换服务暂时不可用；放弃旧 Code，等待后重新授权，不重放 token 请求",
      "开始新授权前等待的秒数，不表示重试旧 Code",
    ),
  },
});

export const tokenRefresh = createRoute({
  method: "post",
  path: `${routePrefix}/token/refresh`,
  tags,
  security: [{ [CUSTOM_SSO_BASIC_SECURITY_SCHEME]: [] }],
  request: {
    body: {
      content: {
        "application/x-www-form-urlencoded": {
          schema: z.object({ refresh_token: z.string().min(1) }).strict(),
        },
      },
      required: true,
    },
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.UNAUTHORIZED]: tokenUnauthorizedResponse,
    [HttpStatusCodes.OK]: jsonContent(createSuccessResponseSchema(SsoTokenRefreshResultSchema), "刷新后的会话凭据"),
    [HttpStatusCodes.TOO_MANY_REQUESTS]: {
      ...jsonContent(
        StandardErrorResponseSchema.extend({ code: z.literal(AuthErrorCode.SsoClientAuthRateLimited) }),
        "该 Client Code 与来源 IP 的客户端认证失败次数达到上限。Refresh Token 尚未消费。",
      ),
      headers: {
        "Retry-After": { description: "可重试前等待的秒数", schema: { type: "integer", minimum: 1 } },
      },
    },
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: createCustomSsoUnavailableResponse("刷新服务暂时不可用"),
  },
});

export const authorize = createRoute({
  middleware: [sensitiveNoStore],
  method: "get",
  path: `${routePrefix}/authorize`,
  tags,
  request: {
    query: z.object({
      client: CustomSsoClientCodeSchema,
      redirectUrl: z.url().openapi({ example: "http://localhost:8080" }),
      callbackUrl: z.url().optional(),
      state: z.string().optional().openapi({ example: "opaque-client-state" }),
      resumeHandle: z.string().optional(),
      code_challenge: z.string().optional(),
      code_challenge_method: z.string().optional(),
      prompt: z.string().optional(),
      max_age: z.string().optional(),
    }),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.MOVED_TEMPORARILY]: {
      description: "继续登录、跳转已登记的回调、静默登录失败时跳转应用，或在不符合准入策略时跳转 IAM 无权限页",
    },
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: createCustomSsoUnavailableResponse(
      "Client Snapshot、Subject Access 或应用准入暂时不可用；等待后重新发起应用授权",
    ),
  },
});

const continuationQuery = z.object({
  ssoReturn: ContinuationHandleSchema,
  oidcReturn: z.never().openapi({ type: "string", not: {} }).optional(),
});

export const loginGuard = createRoute({
  middleware: [sensitiveNoStore],
  method: "get",
  path: `${routePrefix}/login-guard`,
  tags,
  request: {
    query: continuationQuery,
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(
      createSuccessResponseSchema(
        LoginPageGuardResultSchema.safeExtend({ reauth: z.boolean().optional() }).openapi("LoginPageGuardResult"),
      ),
      "统一登录页重入守卫决策",
    ),
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: customSsoUnavailableResponse,
  },
});

export const resume = createRoute({
  middleware: [sensitiveNoStore],
  method: "get",
  path: `${routePrefix}/resume`,
  tags,
  request: {
    query: continuationQuery,
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.MOVED_TEMPORARILY]: {
      description: "跳转已登记的回调或 IAM 无权限页",
    },
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: customSsoUnavailableResponse,
  },
});

export const logout = createRoute({
  middleware: [sensitiveNoStore],
  method: "get",
  path: `${routePrefix}/logout`,
  tags,
  request: {
    query: z.object({
      redirectUrl: z.string().optional().openapi({ example: "/portal/login" }),
      client: z
        .union([z.literal(""), CustomSsoClientCodeSchema])
        .optional()
        .openapi({ example: "tender" }),
      token: z.string().optional().openapi({ example: "abcd" }),
    }),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.MOVED_TEMPORARILY]: {
      description: "登出成功",
    },
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: createCustomSsoUnavailableResponse("应用跳转配置或会话暂时不可用"),
  },
});

export const authz = createRoute({
  middleware: [sensitiveNoStore],
  method: "get",
  path: `${routePrefix}/authz`,
  tags,
  description:
    "Requires encoded Client and trusted X-Forwarded-Uri headers plus an authenticated Local Session. OpenAPI clients use the raw Local Session ID through the Authorization security scheme; browser calls may instead use the local_{encodedClientCode}_session cookie set by the Gateway or client.",
  security: [{ [CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_SCHEME]: [] }],
  request: {
    headers: GatewayAuthzRequestHeadersSchema,
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: {
      ...jsonContent(createSuccessResponseSchema(z.string()), "准许"),
      headers: {
        "X-User-Info": {
          description: "与响应 data 完全相同的 Base64 Gateway Subject JSON",
          schema: { type: "string" },
        },
      },
    },
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: createCustomSsoUnavailableResponse(
      "Subject Access 或 Gateway Subject Projection 暂时不可用",
    ),
  },
});

export const userInfo = createRoute({
  middleware: [sensitiveNoStore],
  method: "get",
  path: `${routePrefix}/user-info`,
  tags,
  description:
    "Requires the encoded Client header and an authenticated session. OpenAPI clients use the raw session ID through the Authorization security scheme; browser calls may instead use global_session for Client=iam or the local_{encodedClientCode}_session cookie set by the Gateway or client for other clients.",
  security: [{ [CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_SCHEME]: [] }],
  request: {
    headers: CustomSsoDeliveryRequestHeadersSchema,
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(
      createSuccessResponseSchema(CustomSsoSubjectProjectionSchema),
      "当前 Custom SSO Client 可见的主体投影",
    ),
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: createCustomSsoUnavailableResponse(
      "Subject Access 或 Client Subject Projection 暂时不可用",
    ),
  },
});
