import { type AdminAccess, createAdminAccess } from "@admin/domain/access";
import { AdminAccessContext } from "@admin/hooks/useAccess";
import { type RenderOptions, render as testingLibraryRender } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ConfigProvider } from "antd";
import { createContext, type ReactElement, type ReactNode, useContext } from "react";
import { createMemoryRouter, type RouteObject, RouterProvider } from "react-router";
import { domConfig } from "./dom-config";
import { adminCapabilitySummary } from "./mocks/fixtures";

const fullAdminAccess = createAdminAccess({ capabilities: adminCapabilitySummary });
const deniedAccess = createAdminAccess({});

let testAccess = fullAdminAccess;

export function setTestAccess(permissions: Partial<AdminAccess>) {
  testAccess = { ...deniedAccess, ...permissions };
}

export function resetTestAccess() {
  testAccess = fullAdminAccess;
}

const RenderContentContext = createContext<ReactNode>(null);

function RenderContent() {
  return useContext(RenderContentContext);
}

type AdminRenderOptions = RenderOptions & {
  initialEntry?: string;
  path?: string;
};

function Providers({ children, router }: { children: ReactNode; router: ReturnType<typeof createMemoryRouter> }) {
  return (
    <ConfigProvider {...domConfig}>
      <AdminAccessContext.Provider value={testAccess}>
        <RenderContentContext.Provider value={children}>
          <RouterProvider router={router} />
        </RenderContentContext.Provider>
      </AdminAccessContext.Provider>
    </ConfigProvider>
  );
}

export function render(ui: ReactElement, { initialEntry = "/", path = "*", ...options }: AdminRenderOptions = {}) {
  const routes: RouteObject[] = [{ path, Component: RenderContent }];
  if (path !== "*") routes.push({ path: "*", element: null });
  const router = createMemoryRouter(routes, { initialEntries: [initialEntry] });

  return {
    user: userEvent.setup({ delay: null }),
    router,
    ...testingLibraryRender(ui, {
      ...options,
      wrapper: ({ children }) => <Providers router={router}>{children}</Providers>,
    }),
  };
}

export * from "@testing-library/react";
