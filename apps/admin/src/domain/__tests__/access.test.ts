import type { AdminCapabilitySummary } from "@iam/contracts-directory";
import { expect, it } from "vitest";
import { createAdminAccess } from "../access";
import { getAdminRouteAccess } from "../route-registry";

const allowed = { allowed: true, reason: null } as const;
const denied = { allowed: false, reason: "ACTION_NOT_GRANTED" } as const;
const collectionActions: AdminCapabilitySummary["collectionActions"] = {
  delegation: { create: denied },
  user: { create: allowed },
  employment: { create: denied },
  organization: { createRoot: denied },
  organizationResponsibility: { create: allowed, manageTypes: denied },
  position: { create: denied, edit: denied, changeStatus: denied, delete: denied },
};

it("only offers a route home when a module is visible, regardless of collection actions", () => {
  expect(createAdminAccess({}).hasAnyModuleAccess).toBe(false);
  const hidden = createAdminAccess({ capabilities: { visibleModules: [], collectionActions } });
  expect(hidden.hasAnyModuleAccess).toBe(false);
  expect(hidden.canAccessUser).toBe(false);
  const access = createAdminAccess({
    capabilities: { visibleModules: ["organizationResponsibility"], collectionActions },
  });
  expect(access.hasAnyModuleAccess).toBe(true);
  expect(access[getAdminRouteAccess("/organization-responsibilities/assignments")]).toBe(true);
  expect(access[getAdminRouteAccess("/organizations")]).toBe(false);
  expect(access.canCreateOrganizationResponsibility).toBe(true);
  expect(access.canManageOrganizationResponsibilityTypes).toBe(false);
});
