import type { OrganizationResponsibilityAssignmentView } from "@admin/services/organization-responsibility";
import { OrganizationResponsibilityAssignmentStatus } from "@iam/contracts-core";
import type { AssignmentFilters, AssignmentFilterValues, AssignmentListState } from "./types";

export function buildAssignmentSearchQuery(filters: AssignmentFilters, pageSize: number) {
  const { targetOrganizationCode, employmentId, userText, typeCode, lifecycle } = filters;
  return {
    ...(targetOrganizationCode ? { targetOrganizationCode } : {}),
    ...(employmentId ? { employmentId } : {}),
    ...(userText ? { userText } : {}),
    ...(typeCode ? { typeCode } : {}),
    lifecycle,
    pageSize,
  };
}

export function buildAssignmentListState(
  values: AssignmentFilterValues,
  fixedTarget: string | undefined,
  pageSize: number,
): AssignmentListState {
  const targetOrganizationCode = fixedTarget || values.targetOrganizationCode;
  const userText = values.userText?.trim();
  return {
    ...(targetOrganizationCode ? { targetOrganizationCode } : {}),
    ...(values.employmentId ? { employmentId: values.employmentId } : {}),
    ...(values.typeCode ? { typeCode: values.typeCode } : {}),
    ...(userText ? { userText } : {}),
    lifecycle: values.lifecycle ?? "open",
    pageNum: 1,
    pageSize,
  };
}

export function assignmentMatchesFilters(
  assignment: OrganizationResponsibilityAssignmentView,
  filters: AssignmentFilters,
) {
  if (filters.targetOrganizationCode && assignment.targetOrganization.orgCode !== filters.targetOrganizationCode) {
    return false;
  }
  if (filters.employmentId && assignment.holder.employmentId !== filters.employmentId) {
    return false;
  }
  if (filters.typeCode && assignment.type.code !== filters.typeCode) return false;
  if (filters.userText) {
    const keyword = filters.userText.toLowerCase();
    if (
      !assignment.holder.user.name.toLowerCase().includes(keyword) &&
      !assignment.holder.user.username.toLowerCase().includes(keyword)
    )
      return false;
  }
  if (filters.lifecycle === "all") return true;
  const isOpen =
    assignment.status === OrganizationResponsibilityAssignmentStatus.Enable ||
    assignment.status === OrganizationResponsibilityAssignmentStatus.Pause;
  return filters.lifecycle === "open" ? isOpen : !isOpen;
}
