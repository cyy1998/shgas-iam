import type { AuthConfig } from "@sso/types/api";

export function buildLogoutUrl(cfg: AuthConfig, redirectUrl?: string, client?: string): string {
  const params: string[] = [];
  if (redirectUrl) params.push(`redirectUrl=${encodeURIComponent(redirectUrl)}`);
  if (client) params.push(`client=${encodeURIComponent(client)}`);
  return params.length > 0 ? `${cfg.logoutEndpoint}?${params.join("&")}` : cfg.logoutEndpoint;
}
