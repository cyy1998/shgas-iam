import { portalBase } from "@sso/constants/paths";
import { type RenderOptions, render as testingLibraryRender } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ConfigProvider } from "antd";
import type { ReactElement, ReactNode } from "react";
import { BrowserRouter } from "react-router";
import { domConfig } from "./dom-config";

function Providers({ children }: { children: ReactNode }) {
  return (
    <ConfigProvider {...domConfig}>
      <BrowserRouter basename={portalBase}>{children}</BrowserRouter>
    </ConfigProvider>
  );
}

export function render(ui: ReactElement, options?: RenderOptions) {
  return {
    user: userEvent.setup({ delay: null }),
    ...testingLibraryRender(ui, {
      wrapper: Providers,
      ...options,
    }),
  };
}

export * from "@testing-library/react";
export { userEvent };
