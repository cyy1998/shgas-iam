import type { LoginEntryPort } from "@sso/domain/login-entry-controller";
import { fetchAuthCapabilities } from "@sso/services/auth-capabilities";
import { checkLoginPageGuard } from "@sso/services/login-page-guard";
import { replaceBrowserLocation } from "@sso/utils/navigation";

export function createBrowserLoginEntryPort(): LoginEntryPort {
  return {
    checkGuard: checkLoginPageGuard,
    fetchCapabilities: fetchAuthCapabilities,
    replaceLocation: replaceBrowserLocation,
    scheduleTimeout(callback, delayMs) {
      const timeout = globalThis.setTimeout(callback, delayMs);
      return () => globalThis.clearTimeout(timeout);
    },
  };
}
