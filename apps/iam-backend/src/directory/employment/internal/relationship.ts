import type { SqlSession } from "@backend/platform/db";
import { employments, organizationClosures, organizations, positions, users } from "@backend/platform/db/schema/public";
import { EmploymentStatus, OPEN_EMPLOYMENT_STATUSES, OrganizationStatus, PositionStatus } from "@iam/contracts-core";
import { and, eq, inArray, sql } from "drizzle-orm";

export function openEmploymentRelationship(userId: number, orgId: number, posId: number) {
  return and(
    eq(employments.userId, userId),
    eq(employments.orgId, orgId),
    eq(employments.posId, posId),
    inArray(employments.status, OPEN_EMPLOYMENT_STATUSES),
    eq(employments.isDelete, false),
  );
}

export function createPurveyorEmploymentStore(db: SqlSession) {
  return {
    async getPlacement(orgCode: string, posCode: string) {
      const [placement] = await db
        .select({ organizationId: organizations.id, positionId: positions.id })
        .from(sql`(select 1) as probe`)
        .leftJoin(
          organizations,
          and(
            eq(organizations.orgCode, orgCode),
            eq(organizations.status, OrganizationStatus.Enable),
            eq(organizations.isDelete, false),
          ),
        )
        .leftJoin(
          positions,
          and(
            eq(positions.posCode, posCode),
            eq(positions.status, PositionStatus.Enable),
            eq(positions.isDelete, false),
          ),
        );
      if (!placement) throw new Error("Purveyor placement query returned no row");
      return placement;
    },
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
      await db.insert(employments).values({
        userId,
        posId,
        orgId,
        status: EmploymentStatus.Enable,
        startTime: null,
        endTime: null,
      });
    },
  };
}
