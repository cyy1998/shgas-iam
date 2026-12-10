import type { OrganizationResponsibilityAssignmentView } from "@admin/services/organization-responsibility";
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

export const organizationResponsibilityStatusColors = {
  [OrganizationResponsibilityAssignmentStatus.Enable]: "green",
  [OrganizationResponsibilityAssignmentStatus.Pause]: "gold",
  [OrganizationResponsibilityAssignmentStatus.Disable]: "default",
};

export function formatReference(label: string, isDelete: boolean) {
  return isDelete ? `${label}（已删除）` : label;
}

export function formatOrganizationPath(
  path: OrganizationResponsibilityAssignmentView["targetOrganization"]["fullPath"],
) {
  return path.map((organization) => formatReference(organization.orgName, organization.isDelete)).join(" / ");
}
