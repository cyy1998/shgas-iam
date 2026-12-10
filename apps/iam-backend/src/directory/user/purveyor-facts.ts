import type { UserCreateDto } from "@backend/directory/domain/user";
import { createPurveyorEmploymentStore } from "@backend/directory/employment/internal/relationship";
import type { DbClient } from "@backend/platform/db";
import { firstRow } from "@backend/platform/db/query-utils";
import { organizations, positions, users } from "@backend/platform/db/schema/public";
import { and, eq, sql } from "@backend/platform/db/sql";
import type { SqlSession } from "@backend/platform/unit-of-work";
import { OrganizationStatus, PositionStatus, UserStatus } from "@iam/contracts-core";
import { rethrowUserWriteError } from "./internal/records";

async function lockPurveyorContactMobile(db: SqlSession, mobile: string) {
  await db.execute(sql`
    select pg_advisory_xact_lock(
      hashtextextended(${`iam:purveyor-contact:${mobile}`}, 0::bigint)
    )
  `);
}

export function bindPurveyorFacts(db: SqlSession) {
  const employments = createPurveyorEmploymentStore(db);
  return {
    lockPurveyorContactMobile: (mobile: string) => lockPurveyorContactMobile(db, mobile),
    async getUserByMobile(mobile: string) {
      return (
        (await db.query.users.findFirst({
          columns: { id: true },
          where: { mobile, status: UserStatus.Enable, isDelete: false },
        })) ?? null
      );
    },
    async setUser(input: UserCreateDto & { subjectIdentifier: string }) {
      try {
        const [user] = await db.insert(users).values(input).returning({ id: users.id });
        if (!user) throw new Error("Purveyor contact insert returned no row");
        return user;
      } catch (error) {
        rethrowUserWriteError(error, "registration");
      }
    },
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
    getEmploymentByUserOrgPosId: employments.getEmploymentByUserOrgPosId,
    setEmployment: employments.setEmployment,
  };
}

/** The caller owns the Subject Access operation for this identifier. */
export async function resolveDelegationAccount(db: DbClient, subjectIdentifier: string) {
  return firstRow(
    await db
      .select({ id: users.id, username: users.username })
      .from(users)
      .where(eq(users.subjectIdentifier, subjectIdentifier)),
  );
}
