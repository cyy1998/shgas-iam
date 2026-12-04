import type { createRouter } from "@backend/platform/http/core/create-router";
import jsonContent from "@backend/platform/http/core/openapi/helpers/json-content";
import { OidcErrorSchema, OidcLoginGuardSchema, OidcTokenResponseSchema } from "@backend/protocols/oidc/wire";
import { createRoute, type RouteConfig } from "@hono/zod-openapi";
import {
  BAD_REQUEST,
  MOVED_TEMPORARILY,
  OK,
  SEE_OTHER,
  SERVICE_UNAVAILABLE,
  UNAUTHORIZED,
} from "@iam/contracts-core/http";

export function documentOidcRoutes(router: ReturnType<typeof createRouter>, hasTokens: boolean) {
  const protocolError = jsonContent(OidcErrorSchema, "OIDC 协议拒绝");
  const unavailable = jsonContent(OidcErrorSchema, "协议依赖暂不可用");
  const routes: Array<Pick<RouteConfig, "method" | "path" | "responses">> = [
    {
      method: "get",
      path: "/.well-known/openid-configuration",
      responses: { [OK]: { description: "当前 issuer 的发现文档" } },
    },
    ...(["get", "post"] as const).map((method) => ({
      method,
      path: "/auth",
      responses: {
        [OK]: { description: "form_post 授权响应" },
        [MOVED_TEMPORARILY]: { description: "进入 IAM 登录" },
        [SEE_OTHER]: { description: "返回已登记的应用地址" },
      },
    })),
    { method: "get", path: "/login-guard", responses: { [OK]: jsonContent(OidcLoginGuardSchema, "认证续接状态") } },
    { method: "get", path: "/resume", responses: { [SEE_OTHER]: { description: "认证后返回应用" } } },
    ...(["get", "post"] as const).map((method) => ({
      method,
      path: "/session/end",
      responses: { [OK]: { description: "退出确认页" }, [SEE_OTHER]: { description: "退出后的重定向" } },
    })),
    { method: "post", path: "/session/end/confirm", responses: { [SEE_OTHER]: { description: "退出确认后的重定向" } } },
    { method: "get", path: "/session/end/success", responses: { [OK]: { description: "退出完成页" } } },
    ...(hasTokens
      ? ([
          { method: "get", path: "/jwks", responses: { [OK]: { description: "当前和上一代公开签名验证密钥" } } },
          {
            method: "post",
            path: "/token",
            responses: {
              [OK]: jsonContent(OidcTokenResponseSchema, "授权码兑换结果"),
              [UNAUTHORIZED]: protocolError,
            },
          },
          ...(["get", "post"] as const).map((method) => ({
            method,
            path: "/me",
            responses: { [OK]: { description: "当前许可范围的主体资料" }, [UNAUTHORIZED]: protocolError },
          })),
        ] as const)
      : []),
  ];
  // Document the wire without moving validation ahead of protocol authentication or Code location.
  for (const { method, path, responses } of routes) {
    router.openAPIRegistry.registerPath(
      createRoute({
        method,
        path,
        tags: ["OIDC"],
        responses: { ...responses, [BAD_REQUEST]: protocolError, [SERVICE_UNAVAILABLE]: unavailable },
      }),
    );
  }
}
