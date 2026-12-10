import {
  ApartmentOutlined,
  AppstoreOutlined,
  ClusterOutlined,
  FileSearchOutlined,
  HistoryOutlined,
  ProfileOutlined,
  SafetyOutlined,
  SettingOutlined,
  SolutionOutlined,
  SwapOutlined,
  TeamOutlined,
} from "@ant-design/icons";
import type { ComponentType, ReactNode } from "react";
import { Navigate, type RouteObject } from "react-router";
import type { createAdminAccess } from "./access";
import { type AdminManagementPath, adminManagementPaths, getAdminRouteAccess } from "./route-registry";

type ManagementPage = {
  route: RouteObject;
  menu?: { name: string; icon?: ReactNode; order: number; parent?: AdminManagementPath };
};

export function lazyPage(load: () => Promise<{ default: ComponentType }>) {
  return async () => ({ Component: (await load()).default });
}

export const managementPages = {
  "/users": {
    route: { lazy: lazyPage(() => import("../pages/users")) },
    menu: { name: "用户管理", order: 10, icon: <TeamOutlined /> },
  },
  "/organizations": {
    route: { lazy: lazyPage(() => import("../pages/organizations")) },
    menu: { name: "组织管理", order: 20, icon: <ApartmentOutlined /> },
  },
  "/organization-responsibilities": {
    route: {
      element: <Navigate to="/organization-responsibilities/assignments" replace />,
    },
    menu: { name: "组织责任", order: 30, icon: <ClusterOutlined /> },
  },
  "/organization-responsibilities/assignments": {
    route: {
      lazy: lazyPage(() => import("../pages/organization-responsibilities/OrganizationResponsibilityAssignmentsPage")),
    },
    menu: { name: "责任任命", order: 10, parent: "/organization-responsibilities" },
  },
  "/organization-responsibilities/types": {
    route: {
      lazy: lazyPage(() => import("../pages/organization-responsibilities/OrganizationResponsibilityTypeCatalogPage")),
    },
    menu: { name: "责任类型目录", order: 20, parent: "/organization-responsibilities" },
  },
  "/positions": {
    route: { lazy: lazyPage(() => import("../pages/positions")) },
    menu: { name: "职位管理", order: 40, icon: <SolutionOutlined /> },
  },
  "/employments": {
    route: { lazy: lazyPage(() => import("../pages/employments")) },
    menu: { name: "雇佣关系", order: 50, icon: <ProfileOutlined /> },
  },
  "/clients": {
    route: { lazy: lazyPage(() => import("../pages/clients")) },
    menu: { name: "应用管理", order: 60, icon: <AppstoreOutlined /> },
  },
  "/clients/:clientCode/edit": {
    route: { lazy: lazyPage(() => import("../pages/clients/edit")) },
  },
  "/clients/:clientCode/sso": {
    route: { lazy: lazyPage(() => import("../pages/clients/ClientSsoPage")) },
  },
  "/roles": {
    route: { lazy: lazyPage(() => import("../pages/roles")) },
    menu: { name: "角色管理", order: 70, icon: <SafetyOutlined /> },
  },
  "/delegations": {
    route: { lazy: lazyPage(() => import("../pages/delegations")) },
    menu: { name: "委托管理", order: 90, icon: <SwapOutlined /> },
  },
  "/sessions": {
    route: { lazy: lazyPage(() => import("../pages/sessions")) },
    menu: { name: "会话管理", order: 80, icon: <HistoryOutlined /> },
  },
  "/audit-logs": {
    route: { lazy: lazyPage(() => import("../pages/audit-logs")) },
    menu: { name: "审计日志", order: 100, icon: <FileSearchOutlined /> },
  },
  "/system-config": {
    route: { lazy: lazyPage(() => import("../pages/system-config")) },
    menu: { name: "系统配置", order: 110, icon: <SettingOutlined /> },
  },
} satisfies Record<AdminManagementPath, ManagementPage>;

type ManagementMenuItem = {
  path: AdminManagementPath;
  name: string;
  icon?: ReactNode;
  children?: ManagementMenuItem[];
};

const menuEntries = adminManagementPaths
  .flatMap((path) => {
    const page: ManagementPage = managementPages[path];
    return page.menu ? [{ path, ...page.menu }] : [];
  })
  .sort((first, second) => first.order - second.order);

export function buildAdminMenu(
  access: ReturnType<typeof createAdminAccess>,
  parent?: AdminManagementPath,
): ManagementMenuItem[] {
  return menuEntries
    .filter((entry) => entry.parent === parent && access[getAdminRouteAccess(entry.path)])
    .map(({ path, name, icon }) => {
      const children = buildAdminMenu(access, path);
      return { path, name, icon, children: children.length ? children : undefined };
    });
}
