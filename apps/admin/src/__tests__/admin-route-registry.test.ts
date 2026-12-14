import { createAdminAccess } from "@admin/domain/access";
import {
  ADMIN_MANAGEMENT_ROUTE_REGISTRY,
  type AdminManagementPath,
  getAdminRouteAccess,
  HR_MANUAL_PATH,
} from "@admin/domain/route-registry";
import type { RouteObject } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { adminCapabilitySummary, hrAdminCapabilitySummary } from "~admin/test/mocks/fixtures";
import { adminRoutes } from "../app/routes";

vi.mock("../app/shell/AdminLayout", () => ({ default: () => null }));

function flatten(routes: RouteObject[]): RouteObject[] {
  return routes.flatMap((route) => [route, ...flatten(route.children ?? [])]);
}

describe("Admin route registry", () => {
  it("classifies every management route", () => {
    const routes = flatten(adminRoutes);
    const supportPaths = new Set(["/", "/403", "*", HR_MANUAL_PATH]);
    const managementRoutes = routes.filter((route) => route.path && !supportPaths.has(route.path));

    expect(new Set(managementRoutes.map((route) => route.path))).toEqual(
      new Set(Object.keys(ADMIN_MANAGEMENT_ROUTE_REGISTRY)),
    );
  });

  it("applies scoped module capabilities and distinguishes assignment creation from type management", () => {
    const permissions = createAdminAccess({ capabilities: hrAdminCapabilitySummary });
    const routePermissions = new Map(Object.entries(permissions));
    const allowedPaths = new Set([
      "/users",
      "/organizations",
      "/organization-responsibilities",
      "/organization-responsibilities/assignments",
      "/organization-responsibilities/types",
      "/positions",
      "/employments",
    ]);
    for (const path of Object.keys(ADMIN_MANAGEMENT_ROUTE_REGISTRY) as AdminManagementPath[]) {
      expect(routePermissions.get(getAdminRouteAccess(path)), path).toBe(allowedPaths.has(path));
    }
    expect(permissions.canCreateEmployment).toBe(true);
    expect(permissions.canCreateOrganizationResponsibility).toBe(true);
    for (const action of [
      "canCreateUser",
      "canCreateOrganizationRoot",
      "canManageOrganizationResponsibilityTypes",
      "canCreatePosition",
      "canEditPosition",
      "canChangePositionStatus",
      "canDeletePosition",
      "canCreateDelegation",
    ] as const)
      expect(permissions[action], action).toBe(false);
  });

  it("denies every protected route and collection action before capabilities are available", () => {
    const permissions = createAdminAccess({});
    expect(Object.values(permissions).every((allowed) => allowed === false)).toBe(true);
  });

  it("opens the system configuration route when its module is visible", () => {
    expect(createAdminAccess({ capabilities: adminCapabilitySummary })[getAdminRouteAccess("/system-config")]).toBe(
      true,
    );
  });
});
