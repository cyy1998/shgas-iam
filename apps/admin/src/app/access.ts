import type { AdminCapabilitySummary, AdminModuleCode } from "@iam/contracts-directory";
import { createContext, useContext } from "react";
import { ADMIN_MODULE_ACCESS_KEYS } from "./route-registry";

export function createAdminAccess(initialState: { capabilities?: AdminCapabilitySummary }) {
  const capabilities = initialState?.capabilities;
  const visibleModules = new Set(capabilities?.visibleModules ?? []);

  return {
    canCreateDelegation: capabilities?.collectionActions.delegation?.create.allowed ?? false,
    ...(Object.fromEntries(
      Object.entries(ADMIN_MODULE_ACCESS_KEYS).map(([module, key]) => [
        key,
        visibleModules.has(module as AdminModuleCode),
      ]),
    ) as Record<(typeof ADMIN_MODULE_ACCESS_KEYS)[AdminModuleCode], boolean>),
    canCreateUser: capabilities?.collectionActions.user.create.allowed ?? false,
    canCreateEmployment: capabilities?.collectionActions.employment.create.allowed ?? false,
    canCreateOrganizationRoot: capabilities?.collectionActions.organization.createRoot.allowed ?? false,
    canCreateOrganizationResponsibility:
      capabilities?.collectionActions.organizationResponsibility.create.allowed ?? false,
    canManageOrganizationResponsibilityTypes:
      capabilities?.collectionActions.organizationResponsibility.manageTypes.allowed ?? false,
    canCreatePosition: capabilities?.collectionActions.position.create.allowed ?? false,
    canEditPosition: capabilities?.collectionActions.position.edit.allowed ?? false,
    canChangePositionStatus: capabilities?.collectionActions.position.changeStatus.allowed ?? false,
    canDeletePosition: capabilities?.collectionActions.position.delete.allowed ?? false,
  };
}

export const AdminAccessContext = createContext(createAdminAccess({}));

export function useAccess() {
  return useContext(AdminAccessContext);
}
