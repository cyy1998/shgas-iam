import "antd/dist/reset.css";
import "dayjs/locale/zh-cn";
import "./global.less";
import { adminTheme } from "@admin/constants/theme";
import { ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import dayjs from "dayjs";
import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { restoreLoginRedirectState } from "../utils/auth";
import { adminRoutes } from "./routes";

export function mountAdmin() {
  restoreLoginRedirectState();
  dayjs.locale("zh-cn");
  document.documentElement.classList.add(adminTheme.cssVar.key);

  ConfigProvider.config({
    holderRender: (children) => (
      <ConfigProvider locale={zhCN} theme={adminTheme}>
        {children}
      </ConfigProvider>
    ),
    theme: adminTheme,
  });

  const router = createBrowserRouter(adminRoutes, { basename: import.meta.env.BASE_URL });
  const root = document.getElementById("root");
  if (!root) throw new Error("Admin root element is missing");

  createRoot(root).render(
    <ConfigProvider theme={adminTheme} locale={zhCN}>
      <RouterProvider router={router} />
    </ConfigProvider>,
  );
}
