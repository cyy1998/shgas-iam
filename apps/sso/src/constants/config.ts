function normalizeApiPrefix(value?: string) {
  const prefix = value?.trim() ?? "";
  if (!prefix || prefix === "/") return "";
  return prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
}

// 未设置时使用开发代理与生产网关的默认前缀。显式设为空串或 `/` 时从站点根路径请求 API。
export const API_PREFIX = normalizeApiPrefix(import.meta.env.IAM_SSO_WEB_API_PREFIX ?? "/api/iam");

// 当前应用注册到 SSO 的 client code
export const SSO_CLIENT_CODE = import.meta.env.IAM_SSO_WEB_CLIENT_CODE?.trim() || "iam";

export const SSO_AUTHORIZE_URL = import.meta.env.IAM_SSO_WEB_SSO_AUTHORIZE_URL?.trim() || "/sso/authorize";

// SSO well-known authentication-configuration 端点
export const WELL_KNOWN_URL =
  import.meta.env.IAM_SSO_WEB_WELL_KNOWN_URL?.trim() || "/sso/.well-known/authentication-configuration";

export const CAP_SITE_KEY = import.meta.env.IAM_SSO_WEB_CAP_SITE_KEY?.trim() || "iam-sso";

function withTrailingSlash(value: string) {
  return value.endsWith("/") ? value : `${value}/`;
}

export const CAP_API_ENDPOINT = withTrailingSlash(
  import.meta.env.IAM_SSO_WEB_CAP_ENDPOINT?.trim() || `${API_PREFIX}/auth/captcha/cap/${CAP_SITE_KEY}/`,
);

export const CAP_WASM_URL = import.meta.env.IAM_SSO_WEB_CAP_WASM_URL?.trim() || "/portal/cap/cap_wasm_bg.wasm";

export const CAP_PAKO_URL = import.meta.env.IAM_SSO_WEB_CAP_PAKO_URL?.trim() || "/portal/cap/pako_inflate.min.js";

export const LOGIN_CREDENTIAL_KID = import.meta.env.IAM_SSO_WEB_LOGIN_CREDENTIAL_KID || "";

export const LOGIN_CREDENTIAL_PUBLIC_KEY = import.meta.env.IAM_SSO_WEB_LOGIN_CREDENTIAL_PUBLIC_KEY || "";
