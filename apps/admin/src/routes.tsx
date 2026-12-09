import type { ComponentType } from "react";
import { Navigate, type RouteObject } from "react-router";
import AdminLayout from "./AdminLayout";
import { AdminSessionBoundary, RequireCapability } from "./AdminSessionBoundary";
import { useAccess } from "./admin-access";
import {
  ADMIN_MANAGEMENT_ROUTE_REGISTRY,
  type AdminManagementPath,
  getAdminRouteAccess,
  HR_MANUAL_PATH,
} from "./admin-route-registry";
import { adminSessionRouteId, loadAdminSession } from "./admin-session";

function lazyPage(load: () => Promise<{ default: ComponentType }>) {
  return async () => ({ Component: (await load()).default });
}

const managementPages = {
  "/users": { lazy: lazyPage(() => import("./pages/users")) },
  "/organizations": { lazy: lazyPage(() => import("./pages/organizations")) },
  "/organization-responsibilities": {
    element: <Navigate to="/organization-responsibilities/assignments" replace />,
  },
  "/organization-responsibilities/assignments": {
    lazy: lazyPage(() => import("./pages/organization-responsibilities/OrganizationResponsibilityAssignmentsPage")),
  },
  "/organization-responsibilities/types": {
    lazy: lazyPage(() => import("./pages/organization-responsibilities/OrganizationResponsibilityTypeCatalogPage")),
  },
  "/positions": { lazy: lazyPage(() => import("./pages/positions")) },
  "/employments": { lazy: lazyPage(() => import("./pages/employments")) },
  "/clients": { lazy: lazyPage(() => import("./pages/clients")) },
  "/clients/:clientCode/sso": { lazy: lazyPage(() => import("./pages/clients/ClientSsoPage")) },
  "/clients/:clientCode/edit": { lazy: lazyPage(() => import("./pages/clients/edit")) },
  "/roles": { lazy: lazyPage(() => import("./pages/roles")) },
  "/sessions": { lazy: lazyPage(() => import("./pages/sessions")) },
  "/delegations": { lazy: lazyPage(() => import("./pages/delegations")) },
  "/audit-logs": { lazy: lazyPage(() => import("./pages/audit-logs")) },
  "/system-config": { lazy: lazyPage(() => import("./pages/system-config")) },
} satisfies Record<AdminManagementPath, RouteObject>;

const managementPaths = Object.keys(ADMIN_MANAGEMENT_ROUTE_REGISTRY) as AdminManagementPath[];
const managementRoutes: RouteObject[] = managementPaths.map((path) => ({
  path,
  element: <RequireCapability path={path} />,
  children: [{ index: true, ...managementPages[path] }],
}));

function AdminIndexRedirect() {
  const access = useAccess();
  const destination = managementPaths.find((path) => access[getAdminRouteAccess(path)]);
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
      { path: HR_MANUAL_PATH, lazy: lazyPage(() => import("./pages/help/HrManualPage")) },
      {
        Component: AdminLayout,
        children: [
          { index: true, Component: AdminIndexRedirect },
          ...managementRoutes,
          { path: "/403", lazy: lazyPage(() => import("./pages/403")) },
          { path: "*", element: <Navigate to="/403" replace /> },
        ],
      },
    ],
  },
];
