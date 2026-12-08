import { normalizeApiPrefix } from "./api-prefix";

// 未设置时使用开发代理与生产网关的默认前缀。显式设为空串或 `/` 时从站点根路径请求 API。
export const API_PREFIX = normalizeApiPrefix(import.meta.env.IAM_ADMIN_WEB_API_PREFIX);

export const APP_TITLE = import.meta.env.IAM_ADMIN_WEB_APP_TITLE?.trim() || "IAM 管理员平台";

export const BRAND_NAME = import.meta.env.IAM_ADMIN_WEB_BRAND_NAME?.trim() || "IAM";

// SSO 授权端点。开发环境走 Vite proxy，生产可配置为完整 URL。
export const SSO_AUTHORIZE_URL = import.meta.env.IAM_ADMIN_WEB_SSO_AUTHORIZE_URL?.trim() || "/sso/authorize";

// SSO 登出端点。同 SSO_AUTHORIZE_URL，开发走 proxy、生产可配置为完整 URL。
export const SSO_LOGOUT_URL = import.meta.env.IAM_ADMIN_WEB_SSO_LOGOUT_URL?.trim() || "/sso/logout";

export const PORTAL_USER_INFO_URL = import.meta.env.IAM_ADMIN_WEB_PORTAL_USER_INFO_URL?.trim() || "/portal/userInfo";

// 当前应用在 SSO 系统中注册的 client code。
export const SSO_CLIENT_CODE = import.meta.env.IAM_ADMIN_WEB_CLIENT_CODE?.trim() || "iam-admin";
