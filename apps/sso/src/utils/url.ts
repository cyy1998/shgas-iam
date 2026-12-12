import { restoreFirstPartySsoBrowserNavigation } from "@iam/contracts-core";
import { resolveSafeMaintenanceRetryTarget, resolveSafeSameOriginRedirect } from "@sso/domain/redirect-url";

type NavigationHistory = Pick<History, "state" | "replaceState">;
type NavigationEventTarget = Pick<Window, "dispatchEvent">;

export function currentSearchParams(): URLSearchParams {
  return new URLSearchParams(window.location.search);
}

export function getQuery(name: string): string | null {
  return currentSearchParams().get(name);
}

export function getSafeRedirect() {
  return resolveSafeSameOriginRedirect(getQuery("redirectUrl"), window.location.origin);
}

export function getMaintenanceRetryTarget(client: string | null) {
  return resolveSafeMaintenanceRetryTarget(getQuery("redirectUrl"), client, window.location.origin);
}

export function restoreLoginRedirectState(
  callbackUrl = window.location.href,
  browserHistory: NavigationHistory = window.history,
  eventTarget: NavigationEventTarget = window,
) {
  return restoreFirstPartySsoBrowserNavigation(callbackUrl, browserHistory, eventTarget, PopStateEvent);
}
