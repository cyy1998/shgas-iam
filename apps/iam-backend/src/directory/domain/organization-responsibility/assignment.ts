import type {
  EmploymentStatus,
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationResponsibilityTypeCode,
  OrganizationStatus,
} from "@iam/contracts-core";
import {
  OrganizationResponsibilityAssignmentCardinality as AssignmentCardinality,
  EmploymentStatus as HolderEmploymentStatus,
  OrganizationResponsibilityAssignmentStatus as ResponsibilityAssignmentStatus,
  OrganizationStatus as TargetOrganizationStatus,
} from "@iam/contracts-core";
import type { OrganizationResponsibilityAssignmentLifecycleCommand } from "@iam/contracts-directory";
import { ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS } from "@iam/contracts-directory";
import {
  OrganizationResponsibilityAssignmentCardinalityConflictError,
  OrganizationResponsibilityAssignmentDuplicateOpenError,
  OrganizationResponsibilityAssignmentNotOpenError,
  OrganizationResponsibilityHolderEmploymentUnavailableError,
  OrganizationResponsibilityTargetOrganizationUnavailableError,
} from "./errors";

export const OPEN_ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_STATUSES: readonly OrganizationResponsibilityAssignmentStatus[] =
  [ResponsibilityAssignmentStatus.Enable, ResponsibilityAssignmentStatus.Pause];

export function isOpenOrganizationResponsibilityAssignmentStatus(status: OrganizationResponsibilityAssignmentStatus) {
  return OPEN_ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_STATUSES.includes(status);
}

export interface OrganizationResponsibilityAssignmentRecordCreate {
  employmentId: number;
  targetOrganizationId: number;
  typeCode: OrganizationResponsibilityTypeCode;
  openCardinality: OrganizationResponsibilityAssignmentCardinality;
  status: OrganizationResponsibilityAssignmentStatus;
  startTime: Date;
  endTime: null;
}

export type OrganizationResponsibilityAssignmentTransition =
  | { changed: false }
  | {
      changed: true;
      fromStatus: OrganizationResponsibilityAssignmentStatus;
      toStatus: OrganizationResponsibilityAssignmentStatus;
    };

export function resolveOrganizationResponsibilityAssignmentTransition(input: {
  command: OrganizationResponsibilityAssignmentLifecycleCommand;
  status: OrganizationResponsibilityAssignmentStatus;
}): OrganizationResponsibilityAssignmentTransition {
  const targetStatus =
    input.command === ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.Pause
      ? ResponsibilityAssignmentStatus.Pause
      : input.command === ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.Resume
        ? ResponsibilityAssignmentStatus.Enable
        : ResponsibilityAssignmentStatus.Disable;
  if (input.status === targetStatus) return { changed: false };
  if (input.status === ResponsibilityAssignmentStatus.Disable)
    throw new OrganizationResponsibilityAssignmentNotOpenError();
  return {
    changed: true,
    fromStatus: input.status,
    toStatus: targetStatus,
  };
}

export function assertOrganizationResponsibilityAssignmentResumeAvailable(input: {
  holderEmployment: {
    status: EmploymentStatus;
    isDelete: boolean;
  } | null;
  targetOrganization: {
    status: OrganizationStatus;
    isDelete: boolean;
  } | null;
}) {
  if (
    input.holderEmployment === null ||
    input.holderEmployment.isDelete ||
    input.holderEmployment.status !== HolderEmploymentStatus.Enable
  ) {
    throw new OrganizationResponsibilityHolderEmploymentUnavailableError();
  }
  if (
    input.targetOrganization === null ||
    input.targetOrganization.isDelete ||
    input.targetOrganization.status !== TargetOrganizationStatus.Enable
  ) {
    throw new OrganizationResponsibilityTargetOrganizationUnavailableError();
  }
}

interface OpenAssignmentSlot {
  id: number;
  employmentId: number;
}

export function assertOrganizationResponsibilityAssignmentSlotAvailable(input: {
  assignmentCardinality: OrganizationResponsibilityAssignmentCardinality;
  employmentId: number;
  existing: OpenAssignmentSlot | null;
}) {
  if (input.existing === null) return;
  if (
    input.assignmentCardinality === AssignmentCardinality.Single &&
    input.existing.employmentId !== input.employmentId
  ) {
    throw new OrganizationResponsibilityAssignmentCardinalityConflictError();
  }
  throw new OrganizationResponsibilityAssignmentDuplicateOpenError();
}

export type OrganizationResponsibilityOpenCardinalityViolation =
  | "single-cardinality-violated"
  | "duplicate-holder"
  | "missing-employment";

export type OrganizationResponsibilityParentLifecycleViolation =
  | "enabled-assignment-without-enabled-employment"
  | "open-assignment-with-ended-employment"
  | "open-assignment-without-enabled-target";

export function getOrganizationResponsibilityParentLifecycleViolation(input: {
  assignmentStatus: OrganizationResponsibilityAssignmentStatus;
  holderEmploymentStatus: EmploymentStatus | null;
  targetOrganizationStatus: OrganizationStatus | null;
}): OrganizationResponsibilityParentLifecycleViolation | null {
  if (input.assignmentStatus === ResponsibilityAssignmentStatus.Disable) return null;
  if (input.targetOrganizationStatus !== TargetOrganizationStatus.Enable)
    return "open-assignment-without-enabled-target";
  if (input.holderEmploymentStatus === null || input.holderEmploymentStatus === HolderEmploymentStatus.Disable) {
    return "open-assignment-with-ended-employment";
  }
  if (
    input.assignmentStatus === ResponsibilityAssignmentStatus.Enable &&
    input.holderEmploymentStatus !== HolderEmploymentStatus.Enable
  ) {
    return "enabled-assignment-without-enabled-employment";
  }
  return null;
}

export function getOrganizationResponsibilityOpenCardinalityViolation(
  rows: readonly {
    id: number;
    typeCode: OrganizationResponsibilityTypeCode;
    assignmentCardinality: OrganizationResponsibilityAssignmentCardinality;
    employmentId: number | null;
  }[],
): OrganizationResponsibilityOpenCardinalityViolation | null {
  const employmentIdsByType = new Map<OrganizationResponsibilityTypeCode, Set<number>>();
  for (const { typeCode, assignmentCardinality, employmentId } of rows) {
    if (employmentId === null) return "missing-employment";
    const employmentIds = employmentIdsByType.get(typeCode);
    if (employmentIds === undefined) {
      employmentIdsByType.set(typeCode, new Set([employmentId]));
      continue;
    }
    if (assignmentCardinality === AssignmentCardinality.Single) return "single-cardinality-violated";
    if (employmentIds.has(employmentId)) return "duplicate-holder";
    employmentIds.add(employmentId);
  }
  return null;
}
