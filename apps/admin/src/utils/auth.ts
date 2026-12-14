import { buildLoginRedirectUrl, buildLogoutRedirectUrl } from "@admin/domain/auth-redirect";
import { restoreFirstPartySsoBrowserNavigation } from "@iam/contracts-core";

type NavigationHistory = Pick<History, "state" | "replaceState">;
type NavigationEventTarget = Pick<Window, "dispatchEvent">;

export function redirectToLogin() {
  window.location.href = buildLoginRedirectUrl(window.location.href);
}

export function restoreLoginRedirectState(
  callbackUrl = window.location.href,
  browserHistory: NavigationHistory = window.history,
  eventTarget: NavigationEventTarget = window,
) {
  return restoreFirstPartySsoBrowserNavigation(callbackUrl, browserHistory, eventTarget, PopStateEvent);
}

export function logout() {
  window.location.href = buildLogoutRedirectUrl(window.location);
}
