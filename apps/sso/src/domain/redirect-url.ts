import { ClientCodeSchema, isRootRelativeNavigation } from "@iam/contracts-core";
import { SSO_AUTHORIZE_URL } from "@sso/constants/config";

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}

function parseSafeRedirectUrl(rawUrl: string | null | undefined, currentOrigin: string): URL | null {
  if (!rawUrl || /[\s\\]/u.test(rawUrl) || hasControlCharacters(rawUrl)) return null;

  const rootRelative = isRootRelativeNavigation(rawUrl);
  if (!rootRelative && !/^https?:\/\/[^/?#@]+(?:[/?#]|$)/iu.test(rawUrl)) return null;
  try {
    const url = rootRelative ? new URL(rawUrl, currentOrigin) : new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username !== "" || url.password !== "") return null;
    return url;
  } catch {
    return null;
  }
}

export function resolveSafeSameOriginRedirect(rawUrl: string | null | undefined, currentOrigin: string): string | null {
  const target = parseSafeRedirectUrl(rawUrl, currentOrigin);
  return target?.origin === currentOrigin ? target.href : null;
}

export function resolveSafeMaintenanceRetryTarget(
  rawUrl: string | null | undefined,
  client: string | null | undefined,
  currentOrigin: string,
): string | null {
  const target = parseSafeRedirectUrl(rawUrl, currentOrigin);
  if (target === null) return null;
  if (target.origin === currentOrigin) return target.href;
  if (!client?.trim() || hasControlCharacters(client) || !ClientCodeSchema.safeParse(client).success) return null;
  try {
    return `${SSO_AUTHORIZE_URL}?client=${encodeURIComponent(client)}&redirectUrl=${encodeURIComponent(target.href)}`;
  } catch {
    return null;
  }
}
