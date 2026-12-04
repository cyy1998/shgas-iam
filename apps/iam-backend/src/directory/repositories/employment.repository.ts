import type { Database, DbClient } from "@backend/platform/db";
import { firstRow } from "@backend/platform/db/query-utils";
import { employments, organizationClosures, organizations, positions, users } from "@backend/platform/db/schema/public";
import { and, asc, eq, inArray, sql } from "@backend/platform/db/sql";
import { EmploymentStatus, OPEN_EMPLOYMENT_STATUSES } from "@iam/contracts-core";

export function openEmploymentRelationship(userId: number, orgId: number, posId: number) {
  return and(
    eq(employments.userId, userId),
    eq(employments.orgId, orgId),
    eq(employments.posId, posId),
    inArray(employments.status, OPEN_EMPLOYMENT_STATUSES),
    eq(employments.isDelete, false),
  );
}

export async function insertEmployment(db: DbClient, data: typeof employments.$inferInsert) {
  return firstRow(await db.insert(employments).values(data).returning());
}

export function createEmploymentRepository(db: DbClient) {
  return {
    async getEmploymentByUserOrgPosId(userId: number, orgId: number, posId: number) {
      const [row] = await db
        .select({ id: employments.id })
        .from(employments)
        .innerJoin(users, eq(users.id, employments.userId))
        .innerJoin(positions, eq(positions.id, employments.posId))
        .innerJoin(organizations, and(eq(organizations.id, employments.orgId), eq(organizations.isDelete, false)))
        .innerJoin(
          organizationClosures,
          and(
            eq(organizationClosures.ancestorId, employments.orgId),
            eq(organizationClosures.descendantId, employments.orgId),
          ),
        )
        .where(openEmploymentRelationship(userId, orgId, posId))
        .limit(1);
      return row ?? null;
    },
    async setEmployment(userId: number, posId: number, orgId: number) {
      return (await insertEmployment(db, {
        userId,
        posId,
        orgId,
        status: EmploymentStatus.Enable,
        startTime: null,
        endTime: null,
      }))!;
    },
  };
}

export function readEmploymentInventory(db: Database) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET TRANSACTION READ ONLY`);
    return tx
      .select({
        id: employments.id,
        userId: employments.userId,
        positionId: employments.posId,
        organizationId: employments.orgId,
        isPrimary: employments.isPrimary,
        status: employments.status,
        startTime: employments.startTime,
        endTime: employments.endTime,
        isDelete: employments.isDelete,
        positionStatus: positions.status,
        positionDeleted: positions.isDelete,
        organizationStatus: organizations.status,
        organizationDeleted: organizations.isDelete,
      })
      .from(employments)
      .leftJoin(positions, eq(positions.id, employments.posId))
      .leftJoin(organizations, eq(organizations.id, employments.orgId))
      .orderBy(asc(employments.id));
  });
}
