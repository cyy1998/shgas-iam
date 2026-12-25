import { EmploymentAlreadyExistsError, PositionNotFoundError } from "@backend/directory/domain/employment/errors";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import {
  findEnabledOrganizationByCode,
  loadOrganizationAncestorPaths,
} from "@backend/directory/organization/internal-queries";
import { findPositionByCode } from "@backend/directory/position/internal-queries";
import type { SqlSession } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { compactUpdate, firstRow, ilikeContainsIf, inArrayIf } from "@backend/platform/db/query-utils";
import type { Employment, Organization, User } from "@backend/platform/db/schema/public";
import { employments, organizationClosures, organizations, positions, users } from "@backend/platform/db/schema/public";
import { EmploymentStatus, OPEN_EMPLOYMENT_STATUSES, OrganizationType } from "@iam/contracts-core";
import type { SQLWrapper } from "drizzle-orm";
import { and, asc, count, desc, eq, exists, inArray, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { EmploymentAdminPaginationQueryDto } from "../admin-schema";
import { lockEmploymentPlacement, openEmploymentRelationship } from "./relationship";

interface AdminEmploymentRecordCreate {
  userId: number;
  posId: number;
  orgId: number;
  isPrimary: boolean;
  startTime: string | null;
  endTime: string | null;
  description: string | null;
  status: EmploymentStatus;
}

interface AdminEmploymentReadScope {
  organizationIds: readonly number[];
}

const EMPLOYMENT_ACTIVE_RELATIONSHIP_UNIQUE_INDEX = "employment_active_relationship_unique_idx";

export type AdminEmploymentRecordUpdate = {
  isPrimary?: boolean;
  startTime?: string | null;
  endTime?: string | null;
  description?: string | null;
  status?: EmploymentStatus;
};

const employmentOrganizationColumns = {
  id: organizations.id,
  orgCode: organizations.orgCode,
  orgName: organizations.orgName,
  status: organizations.status,
  isDelete: organizations.isDelete,
};
const employmentPositionColumns = {
  posCode: positions.posCode,
  posName: positions.posName,
  status: positions.status,
  isDelete: positions.isDelete,
};

export function createEmploymentWriteStore(db: Pick<SqlSession, "select" | "update">) {
  return {
    async lockEmploymentById(id: number, { requireRelations = false } = {}) {
      // Period and profile edits treat orphaned Employments as missing.
      return firstRow(
        await db
          .select()
          .from(employments)
          .where(
            and(
              eq(employments.id, id),
              eq(employments.isDelete, false),
              requireRelations
                ? exists(db.select({ id: users.id }).from(users).where(eq(users.id, employments.userId)))
                : undefined,
              requireRelations
                ? exists(db.select({ id: positions.id }).from(positions).where(eq(positions.id, employments.posId)))
                : undefined,
              requireRelations
                ? exists(
                    db
                      .select({ id: organizations.id })
                      .from(organizations)
                      .innerJoin(
                        organizationClosures,
                        and(
                          eq(organizationClosures.ancestorId, organizations.id),
                          eq(organizationClosures.descendantId, organizations.id),
                        ),
                      )
                      .where(and(eq(organizations.id, employments.orgId), eq(organizations.isDelete, false))),
                  )
                : undefined,
            ),
          )
          .for("update"),
      );
    },
    async updateEmploymentRecord(id: number, data: AdminEmploymentRecordUpdate) {
      try {
        const updated = firstRow(
          await db
            .update(employments)
            .set(compactUpdate(data))
            .where(and(eq(employments.id, id), eq(employments.isDelete, false)))
            .returning(),
        );
        if (updated === null) throw new Error("Employment update returned no row");
        return updated;
      } catch (error) {
        if (isEmploymentActiveRelationshipUniqueViolation(error))
          throw new EmploymentAlreadyExistsError("相同任职关系已存在");
        throw error;
      }
    },
  };
}

function isEmploymentActiveRelationshipUniqueViolation(error: unknown) {
  const detail = extractPostgresError(error);
  return detail?.code === "23505" && detail.constraint === EMPLOYMENT_ACTIVE_RELATIONSHIP_UNIQUE_INDEX;
}

type EmploymentSql = Pick<SqlSession, "query" | "select" | "update" | "insert">;

export function createEmploymentRepository(db: EmploymentSql) {
  const writes = createEmploymentWriteStore(db);
  async function lockEmploymentsByIds(ids: readonly number[]) {
    if (ids.length === 0) return [];
    const selectedIds = [...new Set(ids)];
    const rows = await db
      .select()
      .from(employments)
      .where(inArray(employments.id, selectedIds))
      .orderBy(asc(employments.id))
      .for("update");
    if (rows.length !== selectedIds.length) throw new Error("Selected Employment lock returned missing rows");
    return rows;
  }
  function openEmploymentsForUser(userId: number) {
    return and(
      eq(employments.userId, userId),
      eq(employments.isDelete, false),
      inArray(employments.status, OPEN_EMPLOYMENT_STATUSES),
    );
  }

  return {
    lockEmploymentById: writes.lockEmploymentById,
    lockEmploymentsByIds,
    async getOpenEmploymentIdsByUserId(userId: number) {
      const rows = await db.select({ id: employments.id }).from(employments).where(openEmploymentsForUser(userId));
      return rows.map((row) => row.id);
    },
    async getOpenPrimaryEmploymentIdsByUserId(userId: number) {
      const rows = await db
        .select({ id: employments.id })
        .from(employments)
        .where(and(openEmploymentsForUser(userId), eq(employments.isPrimary, true)));
      return rows.map((row) => row.id);
    },
    async selectEmploymentAndOpenPrimaryIds(id: number) {
      const target = alias(employments, "primary_selection_target");
      const rows = await db
        .select({ id: employments.id })
        .from(target)
        .innerJoin(
          employments,
          or(
            eq(employments.id, target.id),
            and(
              eq(employments.userId, target.userId),
              eq(employments.isDelete, false),
              eq(employments.isPrimary, true),
              inArray(employments.status, OPEN_EMPLOYMENT_STATUSES),
            ),
          ),
        )
        .where(and(eq(target.id, id), eq(target.isDelete, false)));
      return rows.map((row) => row.id);
    },
    async getResignationEmployments(userId: number) {
      return db
        .select({ id: employments.id, organizationId: employments.orgId, status: employments.status })
        .from(employments)
        .where(and(eq(employments.userId, userId), eq(employments.isDelete, false)));
    },
    async getEmploymentAuditRelations({ userId, orgId, posId }: Pick<Employment, "userId" | "orgId" | "posId">) {
      const [row] = await db
        .select({
          user: { username: users.username, name: users.name },
          organization: { orgCode: organizations.orgCode, orgName: organizations.orgName },
          position: { posCode: positions.posCode, posName: positions.posName },
        })
        .from(sql`(select 1) as probe`)
        .leftJoin(users, eq(users.id, userId))
        .leftJoin(organizations, eq(organizations.id, orgId))
        .leftJoin(positions, eq(positions.id, posId));
      return {
        user: row?.user ?? undefined,
        organization: row?.organization ? { assignedOrg: row.organization } : undefined,
        position: row?.position ?? undefined,
      };
    },
    async getEmploymentParents(orgId: number | null, posId: number | null) {
      const [row] = await db
        .select({ organization: employmentOrganizationColumns, position: employmentPositionColumns })
        .from(sql`(select 1) as probe`)
        .leftJoin(organizations, orgId === null ? sql`false` : eq(organizations.id, orgId))
        .leftJoin(positions, posId === null ? sql`false` : eq(positions.id, posId));
      if (!row) throw new Error("Employment parent lookup returned no row");
      return row;
    },
    async getAllEmploymentsByUserIdForAdmin(userId: number, user: User, fullAdmin: boolean) {
      const rows = await db.query.employments.findMany({
        where: {
          userId,
          isDelete: false,
        },
      });
      return await attachEmploymentRelations(rows, db, { user, includeDeletedParents: fullAdmin });
    },
    async getOpenEmploymentByUserOrgPosId(userId: number, orgId: number, posId: number, exceptEmploymentId?: number) {
      return firstRow(
        await db
          .select({ id: employments.id })
          .from(employments)
          .where(
            and(
              openEmploymentRelationship(userId, orgId, posId),
              exceptEmploymentId === undefined ? undefined : ne(employments.id, exceptEmploymentId),
            ),
          )
          .limit(1),
      );
    },
    async getEmploymentByIdForAdmin(id: number, scope?: AdminEmploymentReadScope) {
      const row = await db.query.employments.findFirst({
        where: {
          id,
          isDelete: false,
          ...(scope === undefined ? {} : { orgId: { in: [...scope.organizationIds] } }),
        },
      });
      return (
        (await attachEmploymentRelations(row === undefined ? [] : [row], db, { includeDeletedParents: !scope }))[0] ??
        null
      );
    },
    async searchEmploymentsFuzzyForAdminPaged(
      dto: EmploymentAdminPaginationQueryDto,
      scope?: AdminEmploymentReadScope,
    ) {
      const { pageNum, pageSize } = dto;
      const where = buildEmploymentAdminWhere(dto, db, scope);
      const [rows, totalRows] = await Promise.all([
        db
          .select()
          .from(employments)
          .where(where)
          .orderBy(desc(employments.isPrimary), desc(employments.id))
          .limit(pageSize)
          .offset((pageNum - 1) * pageSize),
        db.select({ value: count() }).from(employments).where(where),
      ]);
      return {
        rows: await attachEmploymentRelations(rows, db, { includeDeletedParents: !scope }),
        total: firstRow(totalRows)?.value ?? 0,
      };
    },
    async createEmploymentRecord(data: AdminEmploymentRecordCreate) {
      const placement = await lockEmploymentPlacement(db, data);
      if (placement.organizationId === null) throw new OrganizationNotFoundError();
      if (placement.positionId === null) throw new PositionNotFoundError();
      try {
        const created = firstRow(
          await db
            .insert(employments)
            .values({
              userId: data.userId,
              posId: data.posId,
              orgId: data.orgId,
              isPrimary: data.isPrimary,
              startTime: data.startTime,
              endTime: data.endTime,
              description: data.description,
              status: data.status,
            })
            .returning(),
        );
        if (created === null) throw new Error("Employment insert returned no row");
        return created;
      } catch (error) {
        if (isEmploymentActiveRelationshipUniqueViolation(error))
          throw new EmploymentAlreadyExistsError("相同任职关系已存在");
        throw error;
      }
    },
    updateEmploymentRecord: writes.updateEmploymentRecord,
  };
}

export type EmploymentRepository = ReturnType<typeof createEmploymentRepository>;

type Position = typeof positions.$inferSelect;
type EmploymentWithRelations = Employment & {
  user: User;
  organization: {
    assignedOrg: EmploymentOrgNode;
    fullOrgPath: EmploymentOrgNode[];
    companyNodes: EmploymentOrgNode[];
  };
  position: Position;
};

type EmploymentOrgNode = Pick<
  Organization,
  "id" | "orgCode" | "orgName" | "orgType" | "level" | "parentId" | "isVirtual" | "isEntity"
> & {
  pathIndex: number;
  distanceToAssignedOrg: number;
};

async function attachEmploymentRelations(
  rows: Employment[],
  tx: EmploymentSql,
  { user, includeDeletedParents }: { user?: User; includeDeletedParents: boolean },
): Promise<EmploymentWithRelations[]> {
  if (rows.length === 0) {
    return [];
  }

  const userIds = [...new Set(rows.map((row) => row.userId))];
  const orgIds = [...new Set(rows.map((row) => row.orgId))];
  const posIds = [...new Set(rows.map((row) => row.posId))];
  const [userRows, ancestorPaths, posRows] = await Promise.all([
    user === undefined ? tx.select().from(users).where(inArray(users.id, userIds)) : [user],
    loadOrganizationAncestorPaths(tx, orgIds, {
      includeDeletedAncestors: includeDeletedParents && rows.some((row) => row.status === EmploymentStatus.Disable),
    }),
    tx
      .select()
      .from(positions)
      .where(and(inArray(positions.id, posIds), includeDeletedParents ? undefined : eq(positions.isDelete, false))),
  ]);

  const userMap = new Map(userRows.map((user) => [user.id, user]));
  const posMap = new Map(posRows.map((pos) => [pos.id, pos]));
  const orgPathMap = new Map(
    [...ancestorPaths].map(([orgId, path]) => [
      orgId,
      path.map(({ depth, status: _status, isDelete: _isDelete, ...org }, pathIndex) => ({
        ...org,
        pathIndex,
        distanceToAssignedOrg: depth,
      })),
    ]),
  );

  return rows
    .filter(
      (row) => row.status === EmploymentStatus.Disable || !ancestorPaths.get(row.orgId)?.some((node) => node.isDelete),
    )
    .map((row) => {
      const fullOrgPath = orgPathMap.get(row.orgId) ?? [];
      const assignedOrg = fullOrgPath.find((node) => node.id === row.orgId);
      return {
        ...row,
        user: userMap.get(row.userId),
        organization:
          assignedOrg === undefined
            ? undefined
            : {
                assignedOrg,
                fullOrgPath,
                companyNodes: fullOrgPath.filter((node) => node.orgType === OrganizationType.Company),
              },
        position: posMap.get(row.posId),
      };
    })
    .filter(
      (row): row is EmploymentWithRelations =>
        row.user !== undefined && row.organization !== undefined && row.position !== undefined,
    );
}

function buildOrganizationFilterCondition(
  organization: EmploymentAdminPaginationQueryDto["conditions"]["exactConditions"]["organization"],
  tx: EmploymentSql,
): SQLWrapper | undefined {
  if (organization === undefined) {
    return undefined;
  }

  const orgCodes = organization.orgCodes;
  const orgTypes = organization.orgTypes;
  if ((orgCodes === undefined || orgCodes.length === 0) && (orgTypes === undefined || orgTypes.length === 0)) {
    return undefined;
  }

  const assigned = alias(organizations, "employment_filter_assigned_org");
  const ancestor = alias(organizations, "employment_filter_ancestor_org");
  const assignedTypeCondition =
    orgTypes === undefined
      ? undefined
      : exists(
          tx
            .select({ value: sql`1` })
            .from(assigned)
            .where(
              and(
                eq(assigned.id, employments.orgId),
                eq(assigned.isDelete, false),
                inArrayIf(assigned.orgType, orgTypes),
              ),
            ),
        );

  if (organization.matchMode === "exact") {
    return and(
      exists(
        tx
          .select({ value: sql`1` })
          .from(assigned)
          .where(
            and(
              eq(assigned.id, employments.orgId),
              eq(assigned.isDelete, false),
              inArrayIf(assigned.orgCode, orgCodes),
            ),
          ),
      ),
      assignedTypeCondition,
    );
  }

  return and(
    exists(
      tx
        .select({ value: sql`1` })
        .from(organizationClosures)
        .innerJoin(ancestor, eq(organizationClosures.ancestorId, ancestor.id))
        .where(
          and(
            eq(organizationClosures.descendantId, employments.orgId),
            eq(ancestor.isDelete, false),
            organization.matchMode === "company" ? eq(ancestor.orgType, OrganizationType.Company) : undefined,
            inArrayIf(ancestor.orgCode, orgCodes),
          ),
        ),
    ),
    assignedTypeCondition,
  );
}

function buildLegacyOrganizationFilterCondition(
  dto: EmploymentAdminPaginationQueryDto,
  tx: EmploymentSql,
): SQLWrapper | undefined {
  const { companyOrgCodes, deptOrgCodes } = dto.conditions.exactConditions;
  if (companyOrgCodes === undefined && deptOrgCodes === undefined) {
    return undefined;
  }
  return and(
    buildOrganizationFilterCondition(
      deptOrgCodes === undefined ? undefined : { orgCodes: deptOrgCodes, matchMode: "exact" },
      tx,
    ),
    buildOrganizationFilterCondition(
      companyOrgCodes === undefined ? undefined : { orgCodes: companyOrgCodes, matchMode: "company" },
      tx,
    ),
  );
}

function buildEmploymentAdminWhere(
  dto: EmploymentAdminPaginationQueryDto,
  tx: EmploymentSql,
  scope?: AdminEmploymentReadScope,
) {
  const endedHistory = scope ? undefined : eq(employments.status, EmploymentStatus.Disable);
  const text = dto.conditions.fuzzyConditions.text;
  const userText = dto.conditions.fuzzyConditions.userText?.replace(/[\\%_]/g, "\\$&");
  const organizationCondition =
    buildOrganizationFilterCondition(dto.conditions.exactConditions.organization, tx) ??
    buildLegacyOrganizationFilterCondition(dto, tx);
  return and(
    eq(employments.isDelete, false),
    inArrayIf(employments.orgId, scope?.organizationIds),
    inArrayIf(employments.status, dto.conditions.exactConditions.statuses),
    dto.conditions.exactConditions.isPrimary === undefined
      ? undefined
      : eq(employments.isPrimary, dto.conditions.exactConditions.isPrimary),
    exists(
      tx
        .select({ value: sql`1` })
        .from(users)
        .where(
          and(
            eq(users.id, employments.userId),
            eq(users.isDelete, false),
            inArrayIf(users.username, dto.conditions.exactConditions.usernames),
            userText === undefined
              ? undefined
              : or(ilikeContainsIf(users.username, userText), ilikeContainsIf(users.name, userText)),
          ),
        ),
    ),
    organizationCondition,
    exists(
      tx
        .select({ value: sql`1` })
        .from(positions)
        .where(
          and(
            eq(positions.id, employments.posId),
            or(
              eq(positions.isDelete, false),
              dto.conditions.exactConditions.posCodes?.length ? undefined : endedHistory,
            ),
            inArrayIf(positions.posCode, dto.conditions.exactConditions.posCodes),
          ),
        ),
    ),
    buildEmploymentFuzzyTextCondition(text, tx, endedHistory),
  );
}

function buildEmploymentFuzzyTextCondition(
  text: string | undefined,
  tx: EmploymentSql,
  endedHistory: SQLWrapper | undefined,
): SQLWrapper | undefined {
  if (text === undefined) {
    return undefined;
  }
  const pattern = `%${text}%`;
  return or(
    sql`${employments.id}::text ILIKE ${pattern}`,
    exists(
      tx
        .select({ value: sql`1` })
        .from(users)
        .where(
          and(
            eq(users.id, employments.userId),
            eq(users.isDelete, false),
            or(ilikeContainsIf(users.username, text), ilikeContainsIf(users.name, text)),
          ),
        ),
    ),
    exists(
      tx
        .select({ value: sql`1` })
        .from(organizations)
        .where(
          and(
            eq(organizations.id, employments.orgId),
            or(eq(organizations.isDelete, false), endedHistory),
            or(ilikeContainsIf(organizations.orgCode, text), ilikeContainsIf(organizations.orgName, text)),
          ),
        ),
    ),
    exists(
      tx
        .select({ value: sql`1` })
        .from(positions)
        .where(
          and(
            eq(positions.id, employments.posId),
            or(eq(positions.isDelete, false), endedHistory),
            or(ilikeContainsIf(positions.posCode, text), ilikeContainsIf(positions.posName, text)),
          ),
        ),
    ),
  );
}

export function createEmploymentOrganizationReader(db: Pick<SqlSession, "query" | "select">) {
  return {
    getOrganizationByCode: (orgCode: string) => findEnabledOrganizationByCode(db, orgCode),
    async isOrganizationDescendantOf(descendantOrgId: number, ancestorOrgCode: string) {
      const ancestor = alias(organizations, "ancestor_check_ancestor");
      const descendant = alias(organizations, "ancestor_check_descendant");
      const rows = await db
        .select({ value: sql`1` })
        .from(organizationClosures)
        .innerJoin(ancestor, eq(organizationClosures.ancestorId, ancestor.id))
        .innerJoin(descendant, eq(organizationClosures.descendantId, descendant.id))
        .where(
          and(
            eq(organizationClosures.descendantId, descendantOrgId),
            eq(descendant.isDelete, false),
            eq(ancestor.orgCode, ancestorOrgCode),
            eq(ancestor.isDelete, false),
          ),
        )
        .limit(1);
      return rows.length > 0;
    },
  };
}

export function createEmploymentPositionReader(db: Pick<SqlSession, "query">) {
  return {
    getPositionByCode: (posCode: string) => findPositionByCode(db, posCode),
  };
}

export function createEmploymentUserReader(db: Pick<SqlSession, "query">) {
  return {
    async getUserByUsernameForAdmin(username: string) {
      return (await db.query.users.findFirst({ where: { username, isDelete: false } })) ?? null;
    },
    async getUserByIdForAdmin(id: number) {
      return (await db.query.users.findFirst({ where: { id, isDelete: false } })) ?? null;
    },
  };
}
