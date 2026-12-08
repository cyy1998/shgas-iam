import { normalizeApiPrefix, portalBase } from "./paths";

type UnsafeEntryTip = { label: string; url: string };

function isUnsafeEntryTip(value: unknown): value is UnsafeEntryTip {
  if (typeof value !== "object" || value === null || !("label" in value) || !("url" in value)) return false;
  if (typeof value.label !== "string" || typeof value.url !== "string") return false;
  const { protocol } = new URL(value.url);
  return protocol === "http:" || protocol === "https:";
}

export function parseUnsafeEntryTips(value?: string): Partial<Record<string, UnsafeEntryTip[]>> {
  if (!value?.trim()) return {};

  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};

    const tipsByOrigin: Partial<Record<string, UnsafeEntryTip[]>> = {};
    for (const [origin, tips] of Object.entries(parsed)) {
      const url = new URL(origin);
      if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== origin) return {};
      if (!Array.isArray(tips) || !tips.every(isUnsafeEntryTip)) return {};
      tipsByOrigin[origin] = tips;
    }
    return tipsByOrigin;
  } catch {
    return {};
  }
}

// 未设置时使用开发代理与生产网关的默认前缀。显式设为空串或 `/` 时从站点根路径请求 API。
export const API_PREFIX = normalizeApiPrefix(import.meta.env.IAM_SSO_WEB_API_PREFIX);

export const APP_TITLE = import.meta.env.IAM_SSO_WEB_APP_TITLE?.trim() || "统一身份认证";

export const BRAND_NAME = import.meta.env.IAM_SSO_WEB_BRAND_NAME?.trim() || "IAM";

export const BRAND_SUBTITLE = import.meta.env.IAM_SSO_WEB_BRAND_SUBTITLE?.trim() || "UNIFIED ACCESS";

export const UNSAFE_ENTRY_TIPS_BY_ORIGIN = parseUnsafeEntryTips(import.meta.env.IAM_SSO_WEB_UNSAFE_ENTRY_TIPS_JSON);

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

export const CAP_WASM_URL = import.meta.env.IAM_SSO_WEB_CAP_WASM_URL?.trim() || `${portalBase}/cap/cap_wasm_bg.wasm`;

export const CAP_PAKO_URL = import.meta.env.IAM_SSO_WEB_CAP_PAKO_URL?.trim() || `${portalBase}/cap/pako_inflate.min.js`;

function parseCapTimeoutMs(value?: string) {
  const input = value?.trim() ?? "";
  const timeoutMs = Number(input);
  // Browser timers store the delay as a signed 32-bit integer.
  return /^\d+$/u.test(input) && timeoutMs > 0 && timeoutMs <= 2_147_483_647 ? timeoutMs : 10_000;
}

export const CAP_TIMEOUT_MS = parseCapTimeoutMs(import.meta.env.IAM_SSO_WEB_CAP_TIMEOUT_MS);

export const LOGIN_CREDENTIAL_KID = import.meta.env.IAM_SSO_WEB_LOGIN_CREDENTIAL_KID || "";

export const LOGIN_CREDENTIAL_PUBLIC_KEY = import.meta.env.IAM_SSO_WEB_LOGIN_CREDENTIAL_PUBLIC_KEY || "";
