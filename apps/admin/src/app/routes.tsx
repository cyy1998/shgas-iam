import { adminManagementPaths, getAdminRouteAccess, HR_MANUAL_PATH } from "@admin/domain/route-registry";
import { useAccess } from "@admin/hooks/useAccess";
import { Navigate, type RouteObject } from "react-router";
import { lazyPage, managementPages } from "./navigation";
import { AdminSessionBoundary, RequireCapability } from "./SessionBoundary";
import { adminSessionRouteId, loadAdminSession } from "./session";
import AdminLayout from "./shell/AdminLayout";

const managementRoutes: RouteObject[] = adminManagementPaths.map((path) => ({
  path,
  element: <RequireCapability path={path} />,
  children: [{ index: true, ...managementPages[path].route }],
}));

function AdminIndexRedirect() {
  const access = useAccess();
  const destination = adminManagementPaths.find((path) => access[getAdminRouteAccess(path)]);
  return <Navigate to={destination ?? "/403"} replace />;
}

export const adminRoutes: RouteObject[] = [
  {
    id: adminSessionRouteId,
    loader: loadAdminSession,
    shouldRevalidate: ({ currentUrl, nextUrl, defaultShouldRevalidate }) =>
      currentUrl.href === nextUrl.href && defaultShouldRevalidate,
    Component: AdminSessionBoundary,
    hydrateFallbackElement: <div />,
    children: [
      { path: HR_MANUAL_PATH, lazy: lazyPage(() => import("../pages/help/HrManualPage")) },
      {
        Component: AdminLayout,
        children: [
          { index: true, Component: AdminIndexRedirect },
          ...managementRoutes,
          { path: "/403", lazy: lazyPage(() => import("../pages/403")) },
          { path: "*", element: <Navigate to="/403" replace /> },
        ],
      },
    ],
  },
];
