import {
  getOrganizationResponsibilityOpenCardinalityViolation,
  getOrganizationResponsibilityParentLifecycleViolation,
  OPEN_ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_STATUSES,
} from "@backend/directory/domain/organization-responsibility";
import type { DbClient } from "@backend/platform/db";
import {
  employments,
  organizationClosures,
  organizationResponsibilityAssignments,
  organizationResponsibilityTypes,
  organizations,
} from "@backend/platform/db/schema/public";
import {
  EmploymentStatus,
  OPEN_EMPLOYMENT_STATUSES,
  type OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationStatus,
} from "@iam/contracts-core";
import { and, eq, inArray, ne, type SQL } from "drizzle-orm";
import {
  type EffectiveOrganizationResponsibility,
  OrganizationResponsibilityIntegrityError,
  type OrganizationResponsibilityResolver,
} from "../errors.ts";

const QUERY_ID_BATCH_SIZE = 1000;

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

interface AssignmentRow {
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

export function createResolver(db: DbClient): OrganizationResponsibilityResolver {
  return {
    async resolveEffectiveResponsibilities(input) {
      const employmentIds = unique(input.employmentIds);
      const result = new Map<number, EffectiveOrganizationResponsibility[]>(employmentIds.map((id) => [id, []]));
      if (employmentIds.length === 0) return result;

      const rows = await loadAssignmentsByIds(db, organizationResponsibilityAssignments.employmentId, employmentIds);
      await assertBatchIntegrity(db, rows, input.at);
      for (const row of rows) {
        if (!isEffective(row, input.at)) continue;
        result.get(row.employmentId)?.push({
          typeCode: row.typeCode,
          targetOrganizationId: row.targetOrganizationId,
        });
      }
      for (const responsibilities of result.values()) responsibilities.sort(compareResponsibilities);
      return result;
    },

    async resolveHolderEmploymentIds(input) {
      const targetOrganizationIds = unique(input.targetOrganizationIds);
      const typeCodes = input.typeCodes === undefined ? undefined : unique(input.typeCodes);
      if (targetOrganizationIds.length === 0 || typeCodes?.length === 0) return [];

      let affectedTargetIds = targetOrganizationIds;
      if (input.includeDescendants !== false) {
        const descendants = new Set<number>();
        for (const batch of queryIdBatches(targetOrganizationIds)) {
          const targetRows = await db
            .select({ targetOrganizationId: organizationClosures.descendantId })
            .from(organizationClosures)
            .where(inArray(organizationClosures.ancestorId, batch));
          for (const row of targetRows) descendants.add(row.targetOrganizationId);
        }
        affectedTargetIds = [...descendants];
      }
      if (affectedTargetIds.length === 0) return [];

      const rows = await loadAssignmentsByIds(
        db,
        organizationResponsibilityAssignments.targetOrganizationId,
        affectedTargetIds,
      );
      await assertBatchIntegrity(db, rows, input.at);
      return unique(
        rows
          .filter((row) => isEffective(row, input.at))
          .filter((row) => typeCodes === undefined || typeCodes.includes(row.typeCode))
          .map((row) => row.employmentId),
      ).sort((left, right) => left - right);
    },

    async resolveHolderEmploymentIdsByTypes(input) {
      const typeCodes = unique(input.typeCodes);
      if (typeCodes.length === 0) return [];
      const rows = await currentAssignmentQuery(db, inArray(organizationResponsibilityAssignments.typeCode, typeCodes));
      await assertBatchIntegrity(db, rows, input.at);
      return unique(rows.filter((row) => isEffective(row, input.at)).map((row) => row.employmentId)).sort(
        (left, right) => left - right,
      );
    },
  };
}

async function loadAssignmentsByIds(
  db: DbClient,
  column:
    | typeof organizationResponsibilityAssignments.employmentId
    | typeof organizationResponsibilityAssignments.targetOrganizationId,
  ids: readonly number[],
) {
  const rows: AssignmentRow[] = [];
  for (const batch of queryIdBatches(ids)) {
    const batchRows = await currentAssignmentQuery(db, inArray(column, batch));
    for (const row of batchRows) rows.push(row);
  }
  return rows;
}

function* queryIdBatches(ids: readonly number[]) {
  for (let offset = 0; offset < ids.length; offset += QUERY_ID_BATCH_SIZE)
    yield ids.slice(offset, offset + QUERY_ID_BATCH_SIZE);
}

function currentAssignmentQuery(db: DbClient, predicate: SQL) {
  return db
    .select({
      assignmentId: organizationResponsibilityAssignments.id,
      employmentId: organizationResponsibilityAssignments.employmentId,
      typeCode: organizationResponsibilityAssignments.typeCode,
      targetOrganizationId: organizationResponsibilityAssignments.targetOrganizationId,
      assignmentStatus: organizationResponsibilityAssignments.status,
      openCardinality: organizationResponsibilityAssignments.openCardinality,
      typeCardinality: organizationResponsibilityTypes.assignmentCardinality,
      typeEnabled: organizationResponsibilityTypes.enabled,
      assignmentStartTime: organizationResponsibilityAssignments.startTime,
      assignmentEndTime: organizationResponsibilityAssignments.endTime,
      holderEmploymentId: employments.id,
      holderEmploymentStatus: employments.status,
      holderEmploymentIsDelete: employments.isDelete,
      targetOrganizationRecordId: organizations.id,
      targetOrganizationStatus: organizations.status,
      targetOrganizationIsDelete: organizations.isDelete,
    })
    .from(organizationResponsibilityAssignments)
    .leftJoin(
      organizationResponsibilityTypes,
      eq(organizationResponsibilityTypes.code, organizationResponsibilityAssignments.typeCode),
    )
    .leftJoin(employments, eq(employments.id, organizationResponsibilityAssignments.employmentId))
    .leftJoin(organizations, eq(organizations.id, organizationResponsibilityAssignments.targetOrganizationId))
    .where(
      and(
        // Unknown statuses must still reach integrity validation; only ended history is excluded.
        ne(organizationResponsibilityAssignments.status, OrganizationResponsibilityAssignmentStatus.Disable),
        predicate,
      ),
    );
}

async function assertBatchIntegrity(db: DbClient, rows: AssignmentRow[], at: Date) {
  for (const row of rows) assertAssignmentIntegrity(row, at);

  const targetOrganizationIds = unique(rows.map((row) => row.targetOrganizationId));
  if (targetOrganizationIds.length === 0) return;
  const targetRows = await loadAssignmentsByIds(
    db,
    organizationResponsibilityAssignments.targetOrganizationId,
    targetOrganizationIds,
  );
  const validatedRows = targetRows.map((row) => {
    assertAssignmentIntegrity(row, at);
    return row;
  });
  assertCardinality(validatedRows);
}

type ValidAssignmentRow = AssignmentRow & { typeCardinality: OrganizationResponsibilityAssignmentCardinality };

function assertAssignmentIntegrity(row: AssignmentRow, at: Date): asserts row is ValidAssignmentRow {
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

function assertCardinality(rows: ValidAssignmentRow[]) {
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

function isEffective(row: AssignmentRow, at: Date) {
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

function compareResponsibilities(
  left: EffectiveOrganizationResponsibility,
  right: EffectiveOrganizationResponsibility,
) {
  if (left.typeCode < right.typeCode) return -1;
  if (left.typeCode > right.typeCode) return 1;
  return left.targetOrganizationId - right.targetOrganizationId;
}

function unique<T>(values: readonly T[]) {
  return [...new Set(values)];
}
