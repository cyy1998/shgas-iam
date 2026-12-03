import { createRoute, z } from "@hono/zod-openapi";
import { commonErrorResponses } from "@iam/api-core/core/openapi/helpers/common-error-responses";
import jsonContent from "@iam/api-core/core/openapi/helpers/json-content";
import createSuccessResponseSchema from "@iam/api-core/core/openapi/schemas/create-success-schema";
import { StandardErrorResponseSchema } from "@iam/api-core/core/openapi/schemas/error-response-schema";
import { sensitiveNoStore } from "@iam/api-core/http";
import {
  CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_SCHEME,
  CustomSsoDeliveryRequestHeadersSchema,
  GatewayAuthzRequestHeadersSchema,
} from "@iam/api-core/http/custom-sso-delivery-openapi";
import { ApiErrorCode, ClientCodeSchema } from "@iam/contracts";
import { HttpStatusCodes } from "@iam/contracts/http";
import { createCustomSsoUnavailableResponse } from "./custom-sso-retryable.openapi";
import { CustomSsoSubjectProjectionSchema } from "./custom-sso-subject.schema";
import { LoginPageGuardResultSchema, SSOMetaInfoSchema, SsoTokenResultSchema } from "./sso.schema";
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

export const endpointsConfiguration = createRoute({
  method: "get",
  path: `${routePrefix}/.well-known/authentication-configuration`,
  tags,
  request: {
    headers: z.object({
      "X-IAM-Entry-Network": z.enum(["internal", "external"]).openapi({
        description: "Trusted entry network injected by APISIX according to the matched SSO host.",
        example: "external",
      }),
    }),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(createSuccessResponseSchema(SSOMetaInfoSchema), "单点登录端点信息"),
  },
});

export const callback = createRoute({
  middleware: [sensitiveNoStore],
  method: "get",
  path: `${routePrefix}/callback`,
  description:
    "授权码通过前置校验后一次消费。失败或响应丢失时返回业务应用重新发起访问；不要刷新携带旧 Code 的 callback。暂态失败可等待 Retry-After 后重新授权，有效根会话可续接。",
  tags,
  request: {
    query: z.object({
      code: z.string().openapi({ example: "dw98qr3hoi2hn" }),
      client: CustomSsoClientCodeSchema,
      redirectUrl: z.url().openapi({ example: "http://localhost:8080" }),
    }),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.MOVED_TEMPORARILY]: {
      description: "本地会话回调成功",
    },
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: customSsoUnavailableResponse,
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
                example: "https://client.example.com/sso/callback",
              }),
            })
            .strict(),
        },
      },
      required: true,
    },
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(
      createSuccessResponseSchema(SsoTokenResultSchema),
      "Independent credential 与受控主体投影",
    ),
    [HttpStatusCodes.TOO_MANY_REQUESTS]: {
      ...jsonContent(
        StandardErrorResponseSchema.extend({ code: z.literal(ApiErrorCode.SsoClientAuthRateLimited) }),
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

export const authorize = createRoute({
  middleware: [sensitiveNoStore],
  method: "get",
  path: `${routePrefix}/authorize`,
  tags,
  request: {
    query: z.object({
      ssoReturn: z
        .string()
        .regex(/^[\w-]{43}$/u)
        .optional(),
      client: CustomSsoClientCodeSchema,
      redirectUrl: z.url().openapi({ example: "http://localhost:8080" }),
      state: z.string().optional().openapi({ example: "opaque-client-state" }),
      token: z.string().optional().openapi({ example: "abcd" }),
    }),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.MOVED_TEMPORARILY]: {
      description: "继续登录、跳转已登记的回调，或在明确不符合准入策略时跳转 IAM 无权限页",
    },
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: createCustomSsoUnavailableResponse(
      "Client Snapshot、Subject Access 或应用准入暂时不可用；等待后重新发起应用授权",
    ),
  },
});

export const loginGuard = createRoute({
  middleware: [sensitiveNoStore],
  method: "get",
  path: `${routePrefix}/login-guard`,
  tags,
  request: {
    query: z.object({
      ssoReturn: z
        .string()
        .regex(/^[\w-]{43}$/u)
        .optional(),
      client: CustomSsoClientCodeSchema,
      redirectUrl: z.url().openapi({ example: "http://localhost:8080" }),
      state: z.string().optional().openapi({ example: "opaque-client-state" }),
    }),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(
      createSuccessResponseSchema(LoginPageGuardResultSchema),
      "统一登录页重入守卫决策",
    ),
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
    "Requires encoded Client and trusted X-Forwarded-Uri headers plus an authenticated Local Session. OpenAPI clients use the raw Local Session ID through the Authorization security scheme; browser calls may instead use the IAM-managed local_{encodedClientCode}_session cookie.",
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
  method: "get",
  path: `${routePrefix}/user-info`,
  tags,
  description:
    "Requires the encoded Client header and an authenticated session. OpenAPI clients use the raw session ID through the Authorization security scheme; browser calls may instead use global_session for Client=iam or the IAM-managed local_{encodedClientCode}_session cookie for other clients.",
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
