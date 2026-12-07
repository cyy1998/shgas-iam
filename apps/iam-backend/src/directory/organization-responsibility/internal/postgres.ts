import { createOrganizationResponsibilityAssignmentLifecycleStore } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle-store";
import { createOrganizationResponsibilityParentLifecycleReader } from "@backend/directory/assignment-resolution/organization-responsibility/parent-lifecycle";
import type { OrganizationResponsibilityReadScope } from "@backend/directory/authorization/admin";
import type { OrganizationResponsibilityAssignmentRecordCreate } from "@backend/directory/domain/organization-responsibility";
import {
  getOrganizationResponsibilityParentLifecycleViolation,
  OPEN_ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_STATUSES,
  OrganizationResponsibilityAssignmentCardinalityConflictError,
  OrganizationResponsibilityAssignmentDuplicateOpenError,
  OrganizationResponsibilityAssignmentUnmanageableConflictError,
  OrganizationResponsibilityTypeCardinalityConflictError,
  OrganizationResponsibilityTypeCodeDuplicateError,
} from "@backend/directory/domain/organization-responsibility";
import { loadOrganizationAncestorPaths } from "@backend/directory/organization/internal/records";
import type {
  OrganizationResponsibilityAssignmentData,
  OrganizationResponsibilityAssignmentLifecycle,
} from "@backend/directory/organization-responsibility/admin-schema";
import type { DbClient } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { firstRow, ilikeContainsIf } from "@backend/platform/db/query-utils";
import {
  employments,
  ORGANIZATION_RESPONSIBILITY_TYPE_CODE_UNIQUE,
  organizationClosures,
  organizationResponsibilityAssignments,
  organizationResponsibilityTypes,
  organizations,
  positions,
  users,
} from "@backend/platform/db/schema/public";
import type { SqlSession } from "@backend/platform/unit-of-work";
import type { EmploymentStatus, OrganizationStatus } from "@iam/contracts-core";
import {
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
  type OrganizationResponsibilityTypeCode,
} from "@iam/contracts-core";
import { and, desc, eq, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

type OrganizationPathNode = OrganizationResponsibilityAssignmentData["targetOrganization"]["fullPath"][number];

type ResponsibilitySql = Pick<SqlSession, "select" | "update" | "insert" | "$count">;

type TypeInsert = typeof organizationResponsibilityTypes.$inferInsert;
type TypePatch = Partial<
  Pick<TypeInsert, "name" | "description" | "assignmentCardinality" | "displayOrder" | "enabled">
>;

const SINGLE_SLOT_INDEX = "org_resp_assignment_open_single_unique_idx";
const MULTIPLE_SLOT_INDEX = "org_resp_assignment_open_multiple_unique_idx";

export function createTypeStore(db: ResponsibilitySql) {
  function typeByCode(code: OrganizationResponsibilityTypeCode) {
    return db.select().from(organizationResponsibilityTypes).where(eq(organizationResponsibilityTypes.code, code));
  }

  function openAssignmentsOfType(code: OrganizationResponsibilityTypeCode) {
    return db
      .select({ targetOrganizationId: organizationResponsibilityAssignments.targetOrganizationId })
      .from(organizationResponsibilityAssignments)
      .where(
        and(
          eq(organizationResponsibilityAssignments.typeCode, code),
          isNotNull(organizationResponsibilityAssignments.openCardinality),
        ),
      );
  }

  return {
    async listTypes() {
      return await db
        .select()
        .from(organizationResponsibilityTypes)
        .orderBy(organizationResponsibilityTypes.displayOrder, organizationResponsibilityTypes.code);
    },
    async getTypeByCode(code: OrganizationResponsibilityTypeCode) {
      return firstRow(await typeByCode(code));
    },
    async lockTypeByCodeForUpdate(code: OrganizationResponsibilityTypeCode) {
      return firstRow(await typeByCode(code).for("update"));
    },
    async lockTypeByCodeForShare(code: OrganizationResponsibilityTypeCode) {
      return firstRow(await typeByCode(code).for("share"));
    },
    async insertType(input: TypeInsert) {
      try {
        const created = firstRow(await db.insert(organizationResponsibilityTypes).values(input).returning());
        if (created === null) throw new Error("Organization Responsibility Type insert returned no row");
        return created;
      } catch (error) {
        const detail = extractPostgresError(error);
        if (detail?.code === "23505" && detail.constraint === ORGANIZATION_RESPONSIBILITY_TYPE_CODE_UNIQUE) {
          throw new OrganizationResponsibilityTypeCodeDuplicateError();
        }
        throw error;
      }
    },
    async updateType(id: number, patch: TypePatch) {
      try {
        const updated = firstRow(
          await db
            .update(organizationResponsibilityTypes)
            .set(patch)
            .where(eq(organizationResponsibilityTypes.id, id))
            .returning(),
        );
        if (updated === null) throw new Error("Locked Organization Responsibility Type update affected no row");
        return updated;
      } catch (error) {
        const detail = extractPostgresError(error);
        if (detail?.code === "23505" && detail.constraint === SINGLE_SLOT_INDEX) {
          throw new OrganizationResponsibilityTypeCardinalityConflictError();
        }
        throw error;
      }
    },
    async hasOpenAssignmentOfType(code: OrganizationResponsibilityTypeCode) {
      return (await openAssignmentsOfType(code).limit(1)).length > 0;
    },
    async hasMultipleOpenAssignmentsForAnyTargetOfType(code: OrganizationResponsibilityTypeCode) {
      const rows = await openAssignmentsOfType(code)
        .groupBy(organizationResponsibilityAssignments.targetOrganizationId)
        .having(sql`count(*) > 1`)
        .limit(1);
      return rows.length > 0;
    },
    async lockOpenAssignmentsOfType(code: OrganizationResponsibilityTypeCode) {
      // Take the same assignment lock order as the Employment lifecycle before the FK cascade.
      await openAssignmentsOfType(code).orderBy(organizationResponsibilityAssignments.id).for("update");
    },
  };
}

export function createAssignmentStore(db: ResponsibilitySql) {
  const typeStore = createTypeStore(db);
  const assignmentLifecycle = createOrganizationResponsibilityAssignmentLifecycleStore(db);

  function isEndpointPairWithinReadScope(input: {
    readScope: OrganizationResponsibilityReadScope;
    holderOrganizationId: number;
    targetOrganizationId: number;
  }) {
    return (
      input.readScope.kind === "full" ||
      (input.readScope.organizationIds.includes(input.holderOrganizationId) &&
        input.readScope.organizationIds.includes(input.targetOrganizationId))
    );
  }

  async function findOpenAssignmentForSlot(input: {
    employmentId: number;
    targetOrganizationId: number;
    typeCode: OrganizationResponsibilityTypeCode;
    assignmentCardinality: OrganizationResponsibilityAssignmentCardinality;
    excludeAssignmentId?: number;
    readScope?: OrganizationResponsibilityReadScope;
  }) {
    const row = firstRow(
      await db
        .select({
          id: organizationResponsibilityAssignments.id,
          employmentId: organizationResponsibilityAssignments.employmentId,
          holderOrganizationId: employments.orgId,
        })
        .from(organizationResponsibilityAssignments)
        .leftJoin(employments, eq(organizationResponsibilityAssignments.employmentId, employments.id))
        .where(
          and(
            eq(organizationResponsibilityAssignments.targetOrganizationId, input.targetOrganizationId),
            eq(organizationResponsibilityAssignments.typeCode, input.typeCode),
            eq(organizationResponsibilityAssignments.openCardinality, input.assignmentCardinality),
            input.excludeAssignmentId === undefined
              ? undefined
              : ne(organizationResponsibilityAssignments.id, input.excludeAssignmentId),
            input.assignmentCardinality === OrganizationResponsibilityAssignmentCardinality.Multiple
              ? eq(organizationResponsibilityAssignments.employmentId, input.employmentId)
              : undefined,
          ),
        )
        .limit(1),
    );
    if (row === null) return null;
    return {
      id: row.id,
      employmentId: row.employmentId,
      isManageable:
        input.readScope === undefined
          ? true
          : row.holderOrganizationId !== null &&
            isEndpointPairWithinReadScope({
              readScope: input.readScope,
              holderOrganizationId: row.holderOrganizationId,
              targetOrganizationId: input.targetOrganizationId,
            }),
    };
  }

  async function readAssignmentViews(input: {
    readScope: OrganizationResponsibilityReadScope;
    targetOrganizationCode?: string;
    employmentId?: number;
    userText?: string;
    typeCode?: OrganizationResponsibilityTypeCode;
    lifecycle: OrganizationResponsibilityAssignmentLifecycle;
    id?: number;
    cursorId?: number;
    limit: number;
    offset?: number;
  }): Promise<{ items: OrganizationResponsibilityAssignmentData[]; total: number }> {
    const holderOrganization = alias(organizations, "responsibility_holder_organization");
    const targetOrganization = alias(organizations, "responsibility_target_organization");
    const userText = input.userText?.replace(/[\\%_]/g, "\\$&");
    const query = db
      .select({
        id: organizationResponsibilityAssignments.id,
        type: {
          code: organizationResponsibilityTypes.code,
          name: organizationResponsibilityTypes.name,
          assignmentCardinality: organizationResponsibilityTypes.assignmentCardinality,
          enabled: organizationResponsibilityTypes.enabled,
        },
        status: organizationResponsibilityAssignments.status,
        startTime: organizationResponsibilityAssignments.startTime,
        endTime: organizationResponsibilityAssignments.endTime,
        employmentId: employments.id,
        holderEmploymentStatus: employments.status,
        holderEmploymentIsDelete: employments.isDelete,
        userId: users.id,
        username: users.username,
        userName: users.name,
        userIsDelete: users.isDelete,
        holderOrganizationId: holderOrganization.id,
        holderOrganizationCode: holderOrganization.orgCode,
        holderOrganizationName: holderOrganization.orgName,
        holderOrganizationIsDelete: holderOrganization.isDelete,
        holderOrganizationPath: holderOrganization.path,
        positionId: positions.id,
        positionCode: positions.posCode,
        positionName: positions.posName,
        positionIsDelete: positions.isDelete,
        targetOrganizationId: targetOrganization.id,
        targetOrganizationCode: targetOrganization.orgCode,
        targetOrganizationName: targetOrganization.orgName,
        targetOrganizationPath: targetOrganization.path,
        targetOrganizationStatus: targetOrganization.status,
        targetOrganizationIsDelete: targetOrganization.isDelete,
      })
      .from(organizationResponsibilityAssignments)
      .leftJoin(
        organizationResponsibilityTypes,
        eq(organizationResponsibilityTypes.code, organizationResponsibilityAssignments.typeCode),
      )
      .leftJoin(
        employments,
        and(eq(organizationResponsibilityAssignments.employmentId, employments.id), eq(employments.isDelete, false)),
      )
      .leftJoin(
        users,
        and(
          eq(employments.userId, users.id),
          or(
            eq(users.isDelete, false),
            eq(organizationResponsibilityAssignments.status, OrganizationResponsibilityAssignmentStatus.Disable),
          ),
        ),
      )
      .leftJoin(
        holderOrganization,
        and(
          eq(employments.orgId, holderOrganization.id),
          or(
            eq(holderOrganization.isDelete, false),
            eq(organizationResponsibilityAssignments.status, OrganizationResponsibilityAssignmentStatus.Disable),
          ),
        ),
      )
      .leftJoin(
        positions,
        and(
          eq(employments.posId, positions.id),
          or(
            eq(positions.isDelete, false),
            eq(organizationResponsibilityAssignments.status, OrganizationResponsibilityAssignmentStatus.Disable),
          ),
        ),
      )
      .leftJoin(
        targetOrganization,
        eq(organizationResponsibilityAssignments.targetOrganizationId, targetOrganization.id),
      )
      .where(
        and(
          input.id === undefined
            ? input.targetOrganizationCode === undefined
              ? undefined
              : eq(targetOrganization.orgCode, input.targetOrganizationCode)
            : eq(organizationResponsibilityAssignments.id, input.id),
          input.readScope.kind === "scoped"
            ? and(
                inArray(holderOrganization.id, [...input.readScope.organizationIds]),
                inArray(targetOrganization.id, [...input.readScope.organizationIds]),
              )
            : undefined,
          input.employmentId === undefined
            ? undefined
            : eq(organizationResponsibilityAssignments.employmentId, input.employmentId),
          or(ilikeContainsIf(users.name, userText), ilikeContainsIf(users.username, userText)),
          input.typeCode === undefined ? undefined : eq(organizationResponsibilityAssignments.typeCode, input.typeCode),
          input.cursorId === undefined ? undefined : lt(organizationResponsibilityAssignments.id, input.cursorId),
          input.id === undefined && input.lifecycle === "open"
            ? inArray(
                organizationResponsibilityAssignments.status,
                OPEN_ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_STATUSES,
              )
            : undefined,
          input.id === undefined && input.lifecycle === "ended"
            ? eq(organizationResponsibilityAssignments.status, OrganizationResponsibilityAssignmentStatus.Disable)
            : undefined,
        ),
      );
    const total = input.offset === undefined ? 0 : await db.$count(query.as("filtered_assignments"));
    const rows = await query
      .orderBy(desc(organizationResponsibilityAssignments.id))
      .limit(input.limit)
      .offset(input.offset ?? 0);

    if (input.id !== undefined && rows[0] !== undefined) {
      const targetOrganizationCode = requireValue(
        rows[0].targetOrganizationCode,
        rows[0].id,
        "target Organization code",
      );
      if (input.targetOrganizationCode !== undefined && targetOrganizationCode !== input.targetOrganizationCode) {
        return { items: [], total };
      }
    }

    const organizationIds = rows.flatMap((row) => [
      requireValue(row.holderOrganizationId, row.id, "holder Organization"),
      requireValue(row.targetOrganizationId, row.id, "target Organization"),
    ]);
    const ancestorPaths = await loadOrganizationAncestorPaths(db, organizationIds, { includeDeletedAncestors: true });
    const paths = new Map(
      [...ancestorPaths].map(([id, path]) => [
        id,
        path.map(({ id, orgCode, orgName, isDelete }) => ({ id, orgCode, orgName, isDelete })),
      ]),
    );

    const items = rows.map((row) => {
      assertAssignmentParentLifecycle({
        id: row.id,
        assignmentStatus: row.status,
        holderEmploymentStatus: row.holderEmploymentStatus,
        holderEmploymentIsDelete: row.holderEmploymentIsDelete,
        targetOrganizationStatus: row.targetOrganizationStatus,
        targetOrganizationIsDelete: row.targetOrganizationIsDelete,
      });
      return {
        id: row.id,
        type: requireValue(row.type, row.id, "Organization Responsibility Type"),
        status: row.status,
        startTime: row.startTime.toISOString(),
        endTime: row.endTime?.toISOString() ?? null,
        holder: {
          employmentId: requireValue(row.employmentId, row.id, "Employment"),
          user: {
            id: requireValue(row.userId, row.id, "User"),
            username: requireValue(row.username, row.id, "User username"),
            name: requireValue(row.userName, row.id, "User name"),
            isDelete: requireValue(row.userIsDelete, row.id, "User"),
          },
          organization: {
            id: requireValue(row.holderOrganizationId, row.id, "holder Organization"),
            orgCode: requireValue(row.holderOrganizationCode, row.id, "holder Organization code"),
            orgName: requireValue(row.holderOrganizationName, row.id, "holder Organization name"),
            isDelete: requireValue(row.holderOrganizationIsDelete, row.id, "holder Organization"),
            fullPath: requirePath(
              paths,
              row.holderOrganizationId,
              row.holderOrganizationPath,
              row.id,
              "holder Organization",
              row.status,
            ),
          },
          position: {
            id: requireValue(row.positionId, row.id, "Position"),
            posCode: requireValue(row.positionCode, row.id, "Position code"),
            posName: requireValue(row.positionName, row.id, "Position name"),
            isDelete: requireValue(row.positionIsDelete, row.id, "Position"),
          },
        },
        targetOrganization: {
          id: requireValue(row.targetOrganizationId, row.id, "target Organization"),
          orgCode: requireValue(row.targetOrganizationCode, row.id, "target Organization code"),
          orgName: requireValue(row.targetOrganizationName, row.id, "target Organization name"),
          isDelete: requireValue(row.targetOrganizationIsDelete, row.id, "target Organization"),
          fullPath: requirePath(
            paths,
            row.targetOrganizationId,
            row.targetOrganizationPath,
            row.id,
            "target Organization",
            row.status,
          ),
        },
      };
    });
    return { items, total };
  }

  return {
    ...assignmentLifecycle,
    ...typeStore,
    async getEmploymentForResponsibilityById(id: number) {
      const row = await db
        .select({
          id: employments.id,
          userId: employments.userId,
          organizationId: employments.orgId,
          status: employments.status,
          isDelete: employments.isDelete,
        })
        .from(employments)
        .where(eq(employments.id, id))
        .limit(1);
      return firstRow(row) ?? null;
    },
    async getOrganizationForResponsibilityByCode(orgCode: string) {
      const row = await db
        .select({
          id: organizations.id,
          orgCode: organizations.orgCode,
          status: organizations.status,
          isDelete: organizations.isDelete,
        })
        .from(organizations)
        .where(eq(organizations.orgCode, orgCode))
        .limit(1);
      return firstRow(row) ?? null;
    },
    findOpenAssignmentForSlot,
    isEndpointPairWithinReadScope,
    async lockAssignmentLifecycleContextById(id: number, { lockTypeForShare }: { lockTypeForShare: boolean }) {
      const selected = firstRow(
        await db
          .select({ typeCode: organizationResponsibilityAssignments.typeCode })
          .from(organizationResponsibilityAssignments)
          .where(eq(organizationResponsibilityAssignments.id, id)),
      );
      if (selected === null) return null;
      if (lockTypeForShare) await typeStore.lockTypeByCodeForShare(selected.typeCode);
      await assignmentLifecycle.lockAssignmentsByIds([id]);
      const row = firstRow(
        await db
          .select({
            assignmentId: organizationResponsibilityAssignments.id,
            employmentId: organizationResponsibilityAssignments.employmentId,
            targetOrganizationId: organizationResponsibilityAssignments.targetOrganizationId,
            typeCode: organizationResponsibilityAssignments.typeCode,
            type: {
              assignmentCardinality: organizationResponsibilityTypes.assignmentCardinality,
              enabled: organizationResponsibilityTypes.enabled,
            },
            assignmentStatus: organizationResponsibilityAssignments.status,
            startTime: organizationResponsibilityAssignments.startTime,
            endTime: organizationResponsibilityAssignments.endTime,
            holderEmploymentId: employments.id,
            holderUserId: employments.userId,
            holderOrganizationId: employments.orgId,
            holderEmploymentStatus: employments.status,
            holderEmploymentIsDelete: employments.isDelete,
            targetOrganizationRowId: organizations.id,
            targetOrganizationStatus: organizations.status,
            targetOrganizationIsDelete: organizations.isDelete,
          })
          .from(organizationResponsibilityAssignments)
          .leftJoin(
            organizationResponsibilityTypes,
            eq(organizationResponsibilityTypes.code, organizationResponsibilityAssignments.typeCode),
          )
          .leftJoin(employments, eq(organizationResponsibilityAssignments.employmentId, employments.id))
          .leftJoin(organizations, eq(organizationResponsibilityAssignments.targetOrganizationId, organizations.id))
          .where(eq(organizationResponsibilityAssignments.id, id))
          .limit(1),
      );
      if (row === null) return null;
      return {
        assignment: {
          id: row.assignmentId,
          employmentId: row.employmentId,
          targetOrganizationId: row.targetOrganizationId,
          typeCode: row.typeCode,
          status: row.assignmentStatus,
          startTime: row.startTime,
          endTime: row.endTime,
        },
        type: row.type,
        employment:
          row.holderEmploymentId === null
            ? null
            : {
                userId: requireValue(row.holderUserId, row.assignmentId, "holder User"),
                organizationId: requireValue(row.holderOrganizationId, row.assignmentId, "holder Organization"),
                status: requireValue(row.holderEmploymentStatus, row.assignmentId, "holder Employment status"),
                isDelete: requireValue(
                  row.holderEmploymentIsDelete,
                  row.assignmentId,
                  "holder Employment deletion state",
                ),
              },
        targetOrganization:
          row.targetOrganizationRowId === null
            ? null
            : {
                status: requireValue(row.targetOrganizationStatus, row.assignmentId, "target Organization status"),
                isDelete: requireValue(
                  row.targetOrganizationIsDelete,
                  row.assignmentId,
                  "target Organization deletion state",
                ),
              },
      };
    },
    async listAssignmentsForAdmin(
      input: {
        targetOrganizationCode?: string;
        employmentId?: number;
        userText?: string;
        typeCode?: OrganizationResponsibilityTypeCode;
        lifecycle: OrganizationResponsibilityAssignmentLifecycle;
        cursorId?: number;
        limit: number;
      },
      readScope: OrganizationResponsibilityReadScope,
    ) {
      if (readScope.kind === "scoped" && readScope.organizationIds.length === 0) {
        return [];
      }
      return (await readAssignmentViews({ ...input, readScope })).items;
    },
    async searchAssignmentPageForAdmin(
      input: {
        targetOrganizationCode?: string;
        employmentId?: number;
        userText?: string;
        typeCode?: OrganizationResponsibilityTypeCode;
        lifecycle: OrganizationResponsibilityAssignmentLifecycle;
        pageNum: number;
        pageSize: number;
      },
      readScope: OrganizationResponsibilityReadScope,
    ) {
      if (readScope.kind === "scoped" && readScope.organizationIds.length === 0) return { items: [], total: 0 };
      return await readAssignmentViews({
        ...input,
        readScope,
        limit: input.pageSize,
        offset: (input.pageNum - 1) * input.pageSize,
      });
    },
    async getAssignmentDetailForAdmin(
      input: { orgCode?: string; id: number },
      readScope: OrganizationResponsibilityReadScope,
    ) {
      if (readScope.kind === "scoped" && readScope.organizationIds.length === 0) {
        return null;
      }
      return (
        firstRow(
          (
            await readAssignmentViews({
              readScope,
              targetOrganizationCode: input.orgCode,
              id: input.id,
              lifecycle: "all",
              limit: 1,
            })
          ).items,
        ) ?? null
      );
    },
    async createAssignmentRecord(
      data: OrganizationResponsibilityAssignmentRecordCreate,
      readScope: OrganizationResponsibilityReadScope,
    ) {
      try {
        const created = firstRow(
          await db
            .insert(organizationResponsibilityAssignments)
            .values(data)
            .returning({ id: organizationResponsibilityAssignments.id }),
        );
        if (created === null) throw new Error("Organization Responsibility Assignment insert affected no row");
        return created;
      } catch (error) {
        const detail = extractPostgresError(error);
        if (detail?.code === "23505") {
          if (detail.constraint === SINGLE_SLOT_INDEX) {
            if (readScope.kind === "scoped") throw new OrganizationResponsibilityAssignmentUnmanageableConflictError();
            throw new OrganizationResponsibilityAssignmentCardinalityConflictError();
          }
          if (detail.constraint === MULTIPLE_SLOT_INDEX)
            throw new OrganizationResponsibilityAssignmentDuplicateOpenError();
        }
        throw error;
      }
    },
  };
}

export function createOrganizationResponsibilityRepository(db: DbClient) {
  const { hasOpenAssignmentTargetingOrganizationSubtree } = createOrganizationResponsibilityParentLifecycleReader(db);
  async function hasOpenAssignmentTargetingOrganizationSubtreeOutsideScope(
    organizationId: number,
    organizationIds: readonly number[],
  ) {
    if (organizationIds.length === 0) return await hasOpenAssignmentTargetingOrganizationSubtree(organizationId);
    const holderOrganization = alias(organizations, "responsibility_blocker_holder_organization");
    const row = firstRow(
      await db
        .select({ id: organizationResponsibilityAssignments.id })
        .from(organizationResponsibilityAssignments)
        .innerJoin(
          organizationClosures,
          eq(organizationResponsibilityAssignments.targetOrganizationId, organizationClosures.descendantId),
        )
        .leftJoin(employments, eq(organizationResponsibilityAssignments.employmentId, employments.id))
        .leftJoin(holderOrganization, eq(employments.orgId, holderOrganization.id))
        .where(
          and(
            eq(organizationClosures.ancestorId, organizationId),
            inArray(organizationResponsibilityAssignments.status, OPEN_ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_STATUSES),
            or(
              isNull(employments.id),
              eq(employments.isDelete, true),
              isNull(holderOrganization.id),
              eq(holderOrganization.isDelete, true),
              notInArray(holderOrganization.id, [...organizationIds]),
              notInArray(organizationResponsibilityAssignments.targetOrganizationId, [...organizationIds]),
            ),
          ),
        )
        .limit(1),
    );
    return row !== null;
  }

  return {
    ...createAssignmentStore(db),
    hasOpenAssignmentTargetingOrganizationSubtree,
    hasOpenAssignmentTargetingOrganizationSubtreeOutsideScope,
  };
}

function requireValue<T>(value: T | null, assignmentId: number, relation: string): T {
  if (value === null) {
    throw new Error(`Organization responsibility assignment ${assignmentId} has no valid ${relation}`);
  }
  return value;
}

function assertTargetOrganizationAvailable(isDelete: boolean | null, assignmentId: number) {
  if (isDelete !== false) {
    throw new Error(`Organization responsibility assignment ${assignmentId} has no valid target Organization`);
  }
}

function assertAssignmentParentLifecycle(input: {
  id: number;
  assignmentStatus: OrganizationResponsibilityAssignmentStatus;
  holderEmploymentStatus: EmploymentStatus | null;
  holderEmploymentIsDelete: boolean | null;
  targetOrganizationStatus: OrganizationStatus | null;
  targetOrganizationIsDelete: boolean | null;
}) {
  if (input.assignmentStatus !== OrganizationResponsibilityAssignmentStatus.Disable)
    assertTargetOrganizationAvailable(input.targetOrganizationIsDelete, input.id);
  const violation = getOrganizationResponsibilityParentLifecycleViolation({
    assignmentStatus: input.assignmentStatus,
    holderEmploymentStatus: input.holderEmploymentIsDelete === false ? input.holderEmploymentStatus : null,
    targetOrganizationStatus: input.targetOrganizationStatus,
  });
  if (violation !== null) {
    throw new Error(`Organization responsibility assignment ${input.id} parent lifecycle is invalid: ${violation}`);
  }
}

function requirePath(
  paths: Map<number, OrganizationPathNode[]>,
  organizationIdValue: number | null,
  organizationPathValue: string | null,
  assignmentId: number,
  relation: string,
  assignmentStatus: OrganizationResponsibilityAssignmentStatus,
) {
  const organizationId = requireValue(organizationIdValue, assignmentId, relation);
  const path = paths.get(organizationId);
  const persistedPath = requireValue(organizationPathValue, assignmentId, `${relation} path`);
  const expectedIds = persistedPath.split("/").filter(Boolean).map(Number);
  if (
    path === undefined ||
    expectedIds.length === 0 ||
    expectedIds.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
    expectedIds.length !== path.length ||
    expectedIds.some((id, index) => path[index]?.id !== id) ||
    (assignmentStatus !== OrganizationResponsibilityAssignmentStatus.Disable && path.some((node) => node.isDelete))
  ) {
    throw new Error(`Organization responsibility assignment ${assignmentId} has no valid ${relation} path`);
  }
  return path;
}

export type OrganizationResponsibilityRepository = ReturnType<typeof createOrganizationResponsibilityRepository>;
