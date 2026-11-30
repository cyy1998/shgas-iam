function normalizeApiPrefix(value?: string) {
  const prefix = value?.trim() ?? "";
  if (!prefix || prefix === "/") return "";
  return prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
}

// 开发代理和生产网关使用同一默认 API 前缀。
export const API_PREFIX = normalizeApiPrefix(import.meta.env.IAM_ADMIN_WEB_API_PREFIX ?? "/api/iam");

// SSO 授权端点。开发环境走 Vite proxy，生产可配置为完整 URL。
export const SSO_AUTHORIZE_URL = import.meta.env.IAM_ADMIN_WEB_SSO_AUTHORIZE_URL || "/sso/authorize";

// SSO 登出端点。同 SSO_AUTHORIZE_URL，开发走 proxy、生产可配置为完整 URL。
export const SSO_LOGOUT_URL = import.meta.env.IAM_ADMIN_WEB_SSO_LOGOUT_URL || "/sso/logout";

// 当前应用在 SSO 系统中注册的 client code。
export const SSO_CLIENT_CODE = import.meta.env.IAM_ADMIN_WEB_CLIENT_CODE || "iam-admin";
