import { SSO_AUTHORIZE_URL, SSO_CLIENT_CODE, SSO_LOGOUT_URL } from "@admin/constants/config";
import { splitFirstPartySsoNavigation } from "@iam/contracts-core";

export function buildLoginRedirectUrl(currentHref: string) {
  const navigation = splitFirstPartySsoNavigation(currentHref);
  const stateQuery = navigation.state === undefined ? "" : `&state=${encodeURIComponent(navigation.state)}`;
  return `${SSO_AUTHORIZE_URL}?client=${SSO_CLIENT_CODE}&redirectUrl=${encodeURIComponent(navigation.redirectUrl)}${stateQuery}`;
}

// 调用后端 /sso/logout：清 global_session cookie 与 Redis 会话，随后 302 回指定地址。
// 回到 Admin 后，启动时的 401 会导向 SSO 登录页。
export function buildLogoutRedirectUrl(
  { origin, pathname }: { origin: string; pathname: string },
  logoutUrl = SSO_LOGOUT_URL,
) {
  // 从当前 pathname 的首段动态推断 base（如 /iam-admin），避免硬编码
  const base = pathname.split("/")[1];
  const appRoot = `${origin}/${base}`;
  const redirectUrl = encodeURIComponent(appRoot);
  const separator = logoutUrl.includes("?") ? "&" : "?";
  return `${logoutUrl}${separator}redirectUrl=${redirectUrl}`;
}
