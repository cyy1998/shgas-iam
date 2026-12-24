import type { DbClient } from "@backend/platform/db";
import {
  employments,
  organizationClosures,
  organizationResponsibilityAssignments,
  organizationResponsibilityTypes,
  organizations,
} from "@backend/platform/db/schema/public";
import { OrganizationResponsibilityAssignmentStatus } from "@iam/contracts-core";
import { and, eq, inArray, ne, type SQL } from "drizzle-orm";
import type { EffectiveOrganizationResponsibility, OrganizationResponsibilityResolver } from "../errors.ts";
import {
  type AssignmentRow,
  assertAssignmentIntegrity,
  assertCardinality,
  compareResponsibilities,
  isEffective,
} from "./assignment-policy";

const QUERY_ID_BATCH_SIZE = 1000;

export function createResolver(db: DbClient): OrganizationResponsibilityResolver {
  return {
    async resolveEffectiveResponsibilities(input) {
      const employmentIds = unique(input.employmentIds);
      const result = new Map<number, EffectiveOrganizationResponsibility[]>(employmentIds.map((id) => [id, []]));
      if (employmentIds.length === 0) return result;

      const rows = await loadAssignmentsByIds(db, organizationResponsibilityAssignments.employmentId, employmentIds);
      await assertPartialBatchIntegrity(db, rows, input.at);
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
      assertCompleteTargetIntegrity(rows, input.at);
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
      await assertPartialBatchIntegrity(db, rows, input.at);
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

async function assertPartialBatchIntegrity(db: DbClient, rows: AssignmentRow[], at: Date) {
  for (const row of rows) assertAssignmentIntegrity(row, at);

  const targetOrganizationIds = unique(rows.map((row) => row.targetOrganizationId));
  if (targetOrganizationIds.length === 0) return;
  const targetRows = await loadAssignmentsByIds(
    db,
    organizationResponsibilityAssignments.targetOrganizationId,
    targetOrganizationIds,
  );
  assertCompleteTargetIntegrity(targetRows, at);
}

function assertCompleteTargetIntegrity(rows: AssignmentRow[], at: Date) {
  const validatedRows = rows.map((row) => {
    assertAssignmentIntegrity(row, at);
    return row;
  });
  assertCardinality(validatedRows);
}

function unique<T>(values: readonly T[]) {
  return [...new Set(values)];
}
