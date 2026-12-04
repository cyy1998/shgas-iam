import { adminRoutes } from "@admin/routes";
import { restoreLoginRedirectState } from "@admin/utils/auth";
import { cleanup, configure, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ConfigProvider } from "antd";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach } from "vitest";

import { domConfig } from "./dom-config";

const routers = new Set<ReturnType<typeof createMemoryRouter>>();

export function renderAdminApp(initialEntry: string, { restoreCallback = false } = {}) {
  window.history.replaceState(null, "", initialEntry);
  if (restoreCallback) restoreLoginRedirectState();
  const { pathname, search, hash } = window.location;
  const router = createMemoryRouter(adminRoutes, {
    basename: "/iam-admin",
    initialEntries: [pathname + search + hash],
  });
  routers.add(router);
  const view = render(
    <ConfigProvider {...domConfig}>
      <RouterProvider router={router} />
    </ConfigProvider>,
  );
  return {
    ...view,
    router,
    user: userEvent.setup({ delay: null }),
    unmount() {
      view.unmount();
      router.dispose();
      routers.delete(router);
    },
  };
}

export function registerAdminAppLifecycle() {
  configure({ asyncUtilTimeout: 3000 });
  afterEach(() => {
    cleanup();
    for (const router of routers) router.dispose();
    routers.clear();
    sessionStorage.clear();
    window.history.replaceState(null, "", "/");
  });
}
