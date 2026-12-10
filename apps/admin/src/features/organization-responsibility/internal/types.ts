import type { OrganizationResponsibilityAssignmentLifecycle } from "@admin/services/organization-responsibility";

export type AssignmentFilterValues = {
  targetOrganizationCode?: string;
  employmentId?: number;
  userText?: string;
  typeCode?: string;
  lifecycle?: OrganizationResponsibilityAssignmentLifecycle;
};

export type AssignmentFilters = AssignmentFilterValues & { lifecycle: OrganizationResponsibilityAssignmentLifecycle };

export type AssignmentListState = AssignmentFilters & {
  pageNum?: number;
  pageSize?: number;
};

export type OrganizationResponsibilityAssignmentState = AssignmentListState & {
  assignmentId: number | null;
};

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
