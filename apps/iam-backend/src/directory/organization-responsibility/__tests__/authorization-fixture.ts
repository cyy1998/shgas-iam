import {
  type AdminOrganizationResponsibilityAuthorization,
  getOrganizationResponsibilityAllowedActions,
} from "@backend/directory/authorization/admin";

export const testFullOrganizationResponsibilityAuthorization = {
  kind: "full",
  readScope: { kind: "full" },
  getAllowedActions: getOrganizationResponsibilityAllowedActions,
  denyMutation: () => {
    throw new Error("mutation denial is outside full-administrator tests");
  },
} as const satisfies AdminOrganizationResponsibilityAuthorization;
