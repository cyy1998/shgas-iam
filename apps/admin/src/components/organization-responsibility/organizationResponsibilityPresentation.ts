import { OrganizationResponsibilityAssignmentStatus } from "@iam/contracts-core";

const statusNames: Record<OrganizationResponsibilityAssignmentStatus, string> = {
  [OrganizationResponsibilityAssignmentStatus.Enable]: "启用",
  [OrganizationResponsibilityAssignmentStatus.Pause]: "暂停",
  [OrganizationResponsibilityAssignmentStatus.Disable]: "已结束",
};

export function formatOrganizationResponsibilityType(
  { code, name }: { code: string; name: string },
  { includeCode = true }: { includeCode?: boolean } = {},
) {
  return includeCode ? `${name}（${code}）` : name;
}

export function formatOrganizationResponsibilityStatus(status: OrganizationResponsibilityAssignmentStatus) {
  return statusNames[status];
}
