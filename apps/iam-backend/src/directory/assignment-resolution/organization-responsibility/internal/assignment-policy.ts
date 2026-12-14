import {
  getOrganizationResponsibilityOpenCardinalityViolation,
  getOrganizationResponsibilityParentLifecycleViolation,
  OPEN_ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_STATUSES,
} from "@backend/directory/domain/organization-responsibility";
import {
  EmploymentStatus,
  OPEN_EMPLOYMENT_STATUSES,
  type OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationStatus,
} from "@iam/contracts-core";
import { type EffectiveOrganizationResponsibility, OrganizationResponsibilityIntegrityError } from "../errors.ts";

const KNOWN_EMPLOYMENT_STATUSES = new Set<EmploymentStatus>([...OPEN_EMPLOYMENT_STATUSES, EmploymentStatus.Disable]);
const KNOWN_ORGANIZATION_STATUSES = new Set<OrganizationStatus>([
  OrganizationStatus.Enable,
  OrganizationStatus.Pause,
  OrganizationStatus.Disable,
]);
const KNOWN_ASSIGNMENT_STATUSES = new Set<OrganizationResponsibilityAssignmentStatus>([
  ...OPEN_ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_STATUSES,
  OrganizationResponsibilityAssignmentStatus.Disable,
]);

export interface AssignmentRow {
  assignmentId: number;
  employmentId: number;
  typeCode: EffectiveOrganizationResponsibility["typeCode"];
  targetOrganizationId: number;
  assignmentStatus: OrganizationResponsibilityAssignmentStatus;
  openCardinality: OrganizationResponsibilityAssignmentCardinality | null;
  typeCardinality: OrganizationResponsibilityAssignmentCardinality | null;
  typeEnabled: boolean | null;
  assignmentStartTime: Date;
  assignmentEndTime: Date | null;
  holderEmploymentId: number | null;
  holderEmploymentStatus: EmploymentStatus | null;
  holderEmploymentIsDelete: boolean | null;
  targetOrganizationRecordId: number | null;
  targetOrganizationStatus: OrganizationStatus | null;
  targetOrganizationIsDelete: boolean | null;
}

type ValidAssignmentRow = AssignmentRow & { typeCardinality: OrganizationResponsibilityAssignmentCardinality };

export function assertAssignmentIntegrity(row: AssignmentRow, at: Date): asserts row is ValidAssignmentRow {
  if (row.typeCardinality === null) throw new OrganizationResponsibilityIntegrityError("assignment-type-unknown");
  if (row.typeEnabled !== true) throw new OrganizationResponsibilityIntegrityError("assignment-type-disabled");
  if (row.openCardinality !== row.typeCardinality)
    throw new OrganizationResponsibilityIntegrityError("assignment-type-cardinality-mismatch");
  if (!KNOWN_ASSIGNMENT_STATUSES.has(row.assignmentStatus))
    throw new OrganizationResponsibilityIntegrityError("assignment-status-unknown");
  if (row.holderEmploymentId === null) throw new OrganizationResponsibilityIntegrityError("holder-employment-missing");
  if (row.holderEmploymentStatus === null || !KNOWN_EMPLOYMENT_STATUSES.has(row.holderEmploymentStatus)) {
    throw new OrganizationResponsibilityIntegrityError("holder-employment-status-unknown");
  }
  if (row.targetOrganizationRecordId === null)
    throw new OrganizationResponsibilityIntegrityError("target-organization-missing");
  if (row.targetOrganizationStatus === null || !KNOWN_ORGANIZATION_STATUSES.has(row.targetOrganizationStatus)) {
    throw new OrganizationResponsibilityIntegrityError("target-organization-status-unknown");
  }
  if (!Number.isFinite(row.assignmentStartTime.getTime()))
    throw new OrganizationResponsibilityIntegrityError("open-assignment-period-invalid");
  if (row.holderEmploymentIsDelete) {
    throw new OrganizationResponsibilityIntegrityError("holder-employment-not-open");
  }
  if (row.targetOrganizationIsDelete) {
    throw new OrganizationResponsibilityIntegrityError("target-organization-not-effective");
  }
  const parentLifecycleViolation = getOrganizationResponsibilityParentLifecycleViolation({
    assignmentStatus: row.assignmentStatus,
    holderEmploymentStatus: row.holderEmploymentStatus,
    targetOrganizationStatus: row.targetOrganizationStatus,
  });
  if (parentLifecycleViolation === "open-assignment-with-ended-employment")
    throw new OrganizationResponsibilityIntegrityError("holder-employment-not-open");
  if (parentLifecycleViolation === "open-assignment-without-enabled-target")
    throw new OrganizationResponsibilityIntegrityError("target-organization-not-effective");
  if (parentLifecycleViolation === "enabled-assignment-without-enabled-employment") {
    throw new OrganizationResponsibilityIntegrityError("enabled-assignment-without-effective-employment");
  }
  if (row.assignmentEndTime !== null) {
    throw new OrganizationResponsibilityIntegrityError("open-assignment-period-invalid");
  }
  if (row.assignmentStartTime.getTime() > at.getTime()) {
    throw new OrganizationResponsibilityIntegrityError("assignment-period-outside-observation");
  }
  if (row.assignmentStatus === OrganizationResponsibilityAssignmentStatus.Enable && !isHolderEmploymentEffective(row)) {
    throw new OrganizationResponsibilityIntegrityError("enabled-assignment-without-effective-employment");
  }
}

export function assertCardinality(rows: ValidAssignmentRow[]) {
  const rowsByTarget = new Map<number, ValidAssignmentRow[]>();
  for (const row of rows) {
    const targetRows = rowsByTarget.get(row.targetOrganizationId) ?? [];
    targetRows.push(row);
    rowsByTarget.set(row.targetOrganizationId, targetRows);
  }
  for (const targetRows of rowsByTarget.values()) {
    const violation = getOrganizationResponsibilityOpenCardinalityViolation(
      targetRows.map((row) => ({
        id: row.assignmentId,
        typeCode: row.typeCode,
        assignmentCardinality: row.typeCardinality,
        employmentId: row.employmentId,
      })),
    );
    if (violation === "missing-employment")
      throw new OrganizationResponsibilityIntegrityError("holder-employment-missing");
    if (violation !== null) throw new OrganizationResponsibilityIntegrityError(violation);
  }
}

export function isEffective(row: AssignmentRow, at: Date) {
  return (
    row.assignmentStatus === OrganizationResponsibilityAssignmentStatus.Enable &&
    row.assignmentStartTime.getTime() <= at.getTime() &&
    (row.assignmentEndTime === null || at.getTime() < row.assignmentEndTime.getTime()) &&
    isHolderEmploymentEffective(row) &&
    row.targetOrganizationStatus === OrganizationStatus.Enable &&
    row.targetOrganizationIsDelete === false
  );
}

function isHolderEmploymentEffective(row: AssignmentRow) {
  return row.holderEmploymentStatus === EmploymentStatus.Enable && row.holderEmploymentIsDelete === false;
}

export function compareResponsibilities(
  left: EffectiveOrganizationResponsibility,
  right: EffectiveOrganizationResponsibility,
) {
  if (left.typeCode < right.typeCode) return -1;
  if (left.typeCode > right.typeCode) return 1;
  return left.targetOrganizationId - right.targetOrganizationId;
}
