import { SsoRoutes } from "@sso/app/SsoRoutes";
import { portalBase } from "@sso/constants/paths";
import { resetLoginCredentialKeyCache } from "@sso/lib/login-credential";
import { restoreLoginRedirectState } from "@sso/utils/url";
import { configure, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ConfigProvider } from "antd";
import { BrowserRouter, MemoryRouter } from "react-router";
import { afterEach, vi } from "vitest";

import { domConfig } from "./dom-config";

export function renderSsoApp(initialEntry: string, { memory = false, restoreCallback = false } = {}) {
  window.history.replaceState(null, "", initialEntry);
  if (restoreCallback) restoreLoginRedirectState();
  const { pathname, search, hash } = window.location;
  // Use BrowserRouter for navigations observed by services that read window.location.
  const Router = memory ? MemoryRouter : BrowserRouter;
  return {
    user: userEvent.setup({ delay: null }),
    ...render(
      <ConfigProvider {...domConfig}>
        <Router basename={portalBase} initialEntries={[pathname + search + hash]}>
          <SsoRoutes />
        </Router>
      </ConfigProvider>,
    ),
  };
}

export function registerSsoAppLifecycle() {
  configure({ asyncUtilTimeout: process.env.CI ? 10_000 : 3000 });
  afterEach(() => {
    resetLoginCredentialKeyCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });
}
