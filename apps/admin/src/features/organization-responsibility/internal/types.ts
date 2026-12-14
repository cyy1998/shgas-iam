import type { OrganizationResponsibilityAssignmentState } from "@admin/domain/organization-responsibility";

export type AssignmentHost =
  | {
      kind: "organization";
      targetOrganizationCode: string;
    }
  | {
      kind: "global";
      state: OrganizationResponsibilityAssignmentState;
      onStateChange: (state: OrganizationResponsibilityAssignmentState) => void;
    };
