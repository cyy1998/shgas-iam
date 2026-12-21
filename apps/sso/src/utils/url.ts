import { restoreFirstPartySsoBrowserNavigation } from "@iam/contracts-core";
import { resolveSafeReturnTarget } from "@sso/domain/redirect-url";

type NavigationHistory = Pick<History, "state" | "replaceState">;
type NavigationEventTarget = Pick<Window, "dispatchEvent">;

export function currentSearchParams(): URLSearchParams {
  return new URLSearchParams(window.location.search);
}

export function getQuery(name: string): string | null {
  return currentSearchParams().get(name);
}

export function getReturnTarget(client: string | null) {
  return resolveSafeReturnTarget(getQuery("redirectUrl"), client, window.location.origin);
}

export function restoreLoginRedirectState(
  callbackUrl = window.location.href,
  browserHistory: NavigationHistory = window.history,
  eventTarget: NavigationEventTarget = window,
) {
  return restoreFirstPartySsoBrowserNavigation(callbackUrl, browserHistory, eventTarget, PopStateEvent);
}
