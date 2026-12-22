import type { createRouter } from "@backend/platform/http/core/create-router";
import jsonContent from "@backend/platform/http/core/openapi/helpers/json-content";
import {
  OidcErrorSchema,
  OidcIntrospectionResponseSchema,
  OidcLoginGuardSchema,
  OidcTokenResponseSchema,
} from "@backend/protocols/oidc/sso";
import { createRoute, type RouteConfig, z } from "@hono/zod-openapi";
import { ContinuationHandleSchema } from "@iam/contracts-auth";
import {
  ClientCodeSchema,
  DEFAULT_CONFIDENTIAL_OIDC_AUTH_METHODS,
  OIDC_FIXED_PROTOCOL_CAPABILITIES,
  OidcScope,
  OidcTokenEndpointAuthMethod,
} from "@iam/contracts-core";
import {
  BAD_REQUEST,
  MOVED_TEMPORARILY,
  OK,
  SEE_OTHER,
  SERVICE_UNAVAILABLE,
  TOO_MANY_REQUESTS,
  UNAUTHORIZED,
} from "@iam/contracts-core/http";

const uiLocales = z
  .string()
  .optional()
  .describe("空格分隔的语言标签。依次匹配中文或英文，再按 Accept-Language 选择，默认简体中文。");

const authorizationRequest = z.object({
  ui_locales: uiLocales,
  response_type: z.literal("code"),
  client_id: ClientCodeSchema,
  redirect_uri: z.url().describe("已登记的回调地址。Public Client 支持环回动态端口及反向域名私有 Scheme。"),
  response_mode: z.enum(["query", "fragment", "form_post"]).optional(),
  scope: z.string().describe("空格分隔，须包含 openid。忽略未知或未配置的其他 scope。"),
  state: z.string().optional().describe("非空白且无控制字符，按原值回传。"),
  nonce: z.string().optional().describe("传入时须非空白且无控制字符。"),
  code_challenge: z
    .string()
    .optional()
    .describe("S256 challenge 为不带填充的 43 字符 Base64URL 值。启用 PKCE 时须与 code_challenge_method 一同提供。"),
  code_challenge_method: z.literal("S256").optional(),
  prompt: z
    .string()
    .optional()
    .describe(
      "空格分隔。login 要求重认证。none 禁止交互且须单独使用。consent 和 select_account 分别返回 consent_required 和 account_selection_required。未使用 none 时忽略未知值。",
    ),
  max_age: z
    .string()
    .regex(/^(?:0|[1-9]\d*)$/u)
    .optional()
    .describe("距上次认证允许的秒数，最大为 9007199254740991。0 要求重认证。"),
  id_token_hint: z.string().optional().describe("已签名的 ID Token。与当前主体不匹配时要求重新登录。"),
});

const logoutRequest = z.object({
  ui_locales: uiLocales,
  client_id: ClientCodeSchema.optional().describe("若同时提供 id_token_hint，须与其 Client 一致。"),
  id_token_hint: z.string().optional().describe("原 issuer 签发的 ID Token，允许过期。当前登录主体须与 hint 一致。"),
  post_logout_redirect_uri: z.url().optional().describe("须精确匹配登记地址，并提供 client_id 或 id_token_hint。"),
  state: z.string().optional().describe("通过 post_logout_redirect_uri 回跳时原样返回。"),
});

const tokenRequest = z.object({
  grant_type: z.enum(["authorization_code", "refresh_token"]),
  code: z.string().optional().describe("授权码兑换必填。"),
  redirect_uri: z.url().optional().describe("授权码兑换必填，须与授权时的 URI 一致，包括环回端口。"),
  refresh_token: z.string().optional().describe("刷新兑换必填，使用上次签发的 Refresh Token。"),
  scope: z
    .string()
    .optional()
    .describe("刷新时可将 scope 缩小到原授权与当前允许范围的非空子集。生效的 scope 不含 openid 时不返回 ID Token。"),
  client_id: ClientCodeSchema.optional().describe("Public Client 和 client_secret_post 必填。"),
  client_secret: z.string().optional().describe("仅 client_secret_post 使用。该认证方式须省略 Authorization。"),
  code_verifier: z.string().optional().describe("仅绑定了 PKCE 的 Code 接受此字段，且兑换时必填。"),
});

const revocationRequest = tokenRequest.pick({ client_id: true, client_secret: true }).extend({
  token: z.string().min(1).describe("当前客户端在此 issuer 取得的 Access Token 或 Refresh Token。"),
  token_type_hint: z
    .string()
    .optional()
    .describe("可提示 access_token 或 refresh_token。忽略未知值和与令牌不符的提示。"),
});

const introspectionRequest = revocationRequest.extend({
  client_id: ClientCodeSchema.optional().describe(
    "仅允许机密客户端使用 HTTP Basic 或 client_secret_post 认证。后者必填 client_id。",
  ),
});

function formBody(schema: z.ZodObject) {
  return { required: true, content: { "application/x-www-form-urlencoded": { schema } } };
}

const publicCacheHeaders = z.object({ "Cache-Control": z.literal("public, max-age=300") });

type OidcRoute = Pick<RouteConfig, "method" | "path" | "request" | "responses">;

export function documentOidcRoutes(router: ReturnType<typeof createRouter>, hasTokens: boolean) {
  const protocolError = jsonContent(OidcErrorSchema, "OIDC 协议拒绝");
  const retryAfter = z.object({ "Retry-After": z.string().describe("等待重试的秒数。") });
  const unavailable = { ...jsonContent(OidcErrorSchema, "协议依赖暂不可用"), headers: retryAfter };
  const clientAuthErrors = {
    [BAD_REQUEST]: jsonContent(OidcErrorSchema, "请求无效或表单客户端认证失败"),
    [UNAUTHORIZED]: {
      ...jsonContent(OidcErrorSchema, "HTTP Basic 客户端认证失败、Authorization 请求头无效或内省缺少客户端认证"),
      headers: z.object({ "WWW-Authenticate": z.literal('Basic realm="oidc"') }),
    },
    [TOO_MANY_REQUESTS]: {
      ...jsonContent(
        OidcErrorSchema,
        "同一客户端和 IP 的认证失败次数已达限制。令牌兑换、撤销和内省共用配额，请按 Retry-After 重试。",
      ),
      headers: retryAfter,
    },
    [SERVICE_UNAVAILABLE]: unavailable,
  };
  function withHtml<T extends typeof protocolError>(error: T) {
    return { ...error, content: { ...error.content, "text/html": { schema: z.string() } } };
  }
  const discovery = z.object({
    issuer: z.url(),
    authorization_endpoint: z.url(),
    authorization_response_iss_parameter_supported: z.literal(true),
    response_types_supported: z.array(z.enum(OIDC_FIXED_PROTOCOL_CAPABILITIES.responseTypes)),
    response_modes_supported: z.array(z.enum(["query", "fragment", "form_post"])),
    grant_types_supported: z.array(z.enum(OIDC_FIXED_PROTOCOL_CAPABILITIES.grantTypes)),
    scopes_supported: z.array(z.enum(OidcScope)),
    claims_supported: z
      .array(z.string())
      .describe("ID Token 和 UserInfo 支持的声明，包含 amr 和 ID Token 中按根会话、issuer、Client 隔离的 sid。"),
    code_challenge_methods_supported: z.array(z.enum(OIDC_FIXED_PROTOCOL_CAPABILITIES.codeChallengeMethods)),
    subject_types_supported: z.array(z.enum(OIDC_FIXED_PROTOCOL_CAPABILITIES.subjectTypes)),
    claims_parameter_supported: z.literal(false),
    request_parameter_supported: z.literal(false),
    request_uri_parameter_supported: z.literal(false),
    end_session_endpoint: z.url(),
    backchannel_logout_supported: z.literal(true),
    backchannel_logout_session_supported: z.literal(true),
    ...(hasTokens && {
      token_endpoint: z.url(),
      revocation_endpoint: z.url(),
      revocation_endpoint_auth_methods_supported: z.array(z.enum(OidcTokenEndpointAuthMethod)),
      introspection_endpoint: z.url(),
      introspection_endpoint_auth_methods_supported: z.array(z.enum(DEFAULT_CONFIDENTIAL_OIDC_AUTH_METHODS)),
      jwks_uri: z.url(),
      userinfo_endpoint: z.url(),
      token_endpoint_auth_methods_supported: z.array(z.enum(OidcTokenEndpointAuthMethod)),
      id_token_signing_alg_values_supported: z.array(z.enum(OIDC_FIXED_PROTOCOL_CAPABILITIES.idTokenSigningAlgorithms)),
    }),
  });
  const continuationRequest = { query: z.object({ oidcReturn: ContinuationHandleSchema }) };
  const routes: OidcRoute[] = [
    ...["/.well-known/openid-configuration", "/.well-known/oauth-authorization-server"].map<OidcRoute>((path) => ({
      method: "get",
      path,
      responses: { [OK]: { ...jsonContent(discovery, "当前 issuer 的发现文档"), headers: publicCacheHeaders } },
    })),
    ...(["get", "post"] as const).map<OidcRoute>((method) => ({
      method,
      path: "/auth",
      request: method === "get" ? { query: authorizationRequest } : { body: formBody(authorizationRequest) },
      responses: {
        [OK]: { description: "form_post 授权响应" },
        [MOVED_TEMPORARILY]: { description: "进入 IAM 登录" },
        [SEE_OTHER]: { description: "返回已登记的应用地址" },
      },
    })),
    {
      method: "get",
      path: "/login-guard",
      request: continuationRequest,
      responses: { [OK]: jsonContent(OidcLoginGuardSchema, "认证续接状态。reauth 为 true 时要求重新验证身份。") },
    },
    {
      method: "get",
      path: "/resume",
      request: continuationRequest,
      responses: {
        [OK]: { description: "form_post 授权响应" },
        [SEE_OTHER]: { description: "认证后返回应用" },
      },
    },
    ...(["get", "post"] as const).map<OidcRoute>((method) => ({
      method,
      path: "/session/end",
      request: method === "get" ? { query: logoutRequest } : { body: formBody(logoutRequest) },
      responses: {
        [OK]: { description: "当前有根会话且未提供 hint、hint 缺少 sid 或同一主体的 sid 不匹配时显示退出确认页" },
        [SEE_OTHER]: {
          description:
            "无有效根会话，或 id_token_hint 的 sub 和 sid 匹配当前根会话并已退出时，直接跳转已登记的退出地址或退出完成页",
        },
      },
    })),
    {
      method: "post",
      path: "/session/end/confirm",
      responses: { [SEE_OTHER]: { description: "确认后跳转退出目标。取消时跳转 /oidc/session/end/cancelled。" } },
    },
    { method: "get", path: "/session/end/success", responses: { [OK]: { description: "退出完成页" } } },
    { method: "get", path: "/session/end/cancelled", responses: { [OK]: { description: "退出已取消并保留登录" } } },
    ...(hasTokens
      ? ([
          {
            method: "get",
            path: "/jwks",
            responses: { [OK]: { description: "当前及可选的上一代公开签名验证密钥", headers: publicCacheHeaders } },
          },
          {
            method: "post",
            path: "/token",
            request: { body: formBody(tokenRequest) },
            responses: {
              [OK]: jsonContent(
                OidcTokenResponseSchema,
                "授权码兑换始终返回 ID Token。刷新时仅在 scope 包含 openid 时返回 ID Token。启用刷新时返回 Refresh Token。根会话有认证方式时，ID Token 包含 amr。具备会话种子时还包含 sid，同一根会话、issuer 和 Client 下刷新时保持不变。",
              ),
              ...clientAuthErrors,
            },
          },
          {
            method: "post",
            path: "/revoke",
            request: { body: formBody(revocationRequest) },
            responses: {
              [OK]: {
                description:
                  "撤销单个 Access Token 或整个 Refresh Token 家族及其派生的 Access Token。未知令牌也返回空响应。",
              },
              ...clientAuthErrors,
            },
          },
          {
            method: "post",
            path: "/introspect",
            request: { body: formBody(introspectionRequest) },
            responses: {
              [OK]: jsonContent(
                OidcIntrospectionResponseSchema,
                "返回当前客户端的有效令牌信息。其他情况仅返回 active 为 false。",
              ),
              ...clientAuthErrors,
            },
          },
          ...(["get", "post"] as const).map((method) => ({
            method,
            path: "/me",
            responses: {
              [OK]: {
                description:
                  "按已签发 Access Token 的 scope 披露。Client 当前 allowedScopes 在新授权和刷新时生效。仅有 openid 时返回 sub。profile 仅提供 name 和 preferred_username。iam:custom_attributes scope 控制同名用户属性。iam:employments 独立提供任职及其组织、岗位和责任目标组织的 customAttributes。",
              },
              [UNAUTHORIZED]: {
                ...jsonContent(OidcErrorSchema, "缺少 Access Token 时响应体为空。令牌无效时返回 invalid_token。"),
                headers: z.object({
                  "WWW-Authenticate": z.string().describe("Bearer 认证质询。缺少令牌时仅包含 realm。"),
                }),
              },
            },
          })),
        ] as const)
      : []),
  ];
  // Document the wire without moving validation ahead of protocol authentication or Code location.
  for (const route of routes) {
    const browserNavigation = ["/auth", "/resume", "/session/end", "/session/end/confirm"].includes(route.path);
    router.openAPIRegistry.registerPath(
      createRoute({
        ...route,
        tags: ["OIDC"],
        responses: {
          [BAD_REQUEST]: browserNavigation ? withHtml(protocolError) : protocolError,
          [SERVICE_UNAVAILABLE]: browserNavigation ? withHtml(unavailable) : unavailable,
          ...route.responses,
        },
      }),
    );
  }
}
