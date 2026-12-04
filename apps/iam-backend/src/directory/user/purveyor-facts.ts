import type { UserCreateDto } from "@backend/directory/domain/user";
import { createEmploymentRepository } from "@backend/directory/repositories/employment.repository";
import { createOrganizationRepository } from "@backend/directory/repositories/organization.repository";
import { createPositionRepository } from "@backend/directory/repositories/position.repository";
import { createUserRepository } from "@backend/directory/repositories/user.repository";
import type { DbClient, DbTransaction } from "@backend/platform/db";
import { firstRow } from "@backend/platform/db/query-utils";
import { users } from "@backend/platform/db/schema/public";
import { eq, sql } from "@backend/platform/db/sql";
import type { SqlSession } from "@backend/platform/unit-of-work";

export async function getActivePurveyorContact(db: DbClient, mobile: string) {
  const user = await createUserRepository(db).getUserByMobile(mobile);
  return user === null ? null : { id: user.id };
}

async function lockPurveyorContactMobile(db: SqlSession, mobile: string) {
  await db.execute(sql`
    select pg_advisory_xact_lock(
      hashtextextended(${`iam:purveyor-contact:${mobile}`}, 0::bigint)
    )
  `);
}

export function bindPurveyorFacts(session: SqlSession) {
  // The shared repositories perform SQL on the supplied session and still declare DbClient.
  const db = session as DbTransaction;
  const users = createUserRepository(db);
  const employments = createEmploymentRepository(db);
  const organizations = createOrganizationRepository(db);
  const positions = createPositionRepository(db, { enabledOnly: true });
  return {
    lockPurveyorContactMobile: (mobile: string) => lockPurveyorContactMobile(session, mobile),
    getUserByMobile: (mobile: string) => getActivePurveyorContact(db, mobile),
    async setUser(input: UserCreateDto & { subjectIdentifier: string }) {
      const user = (await users.setUser(input, "registration"))!;
      return { id: user.id };
    },
    async getOrganizationByCode(code: string) {
      const organization = await organizations.getOrganizationByCode(code);
      return organization === null ? null : { id: organization.id };
    },
    async getPositionByCode(code: string) {
      const position = await positions.getPositionByCode(code);
      return position === null ? null : { id: position.id };
    },
    getEmploymentByUserOrgPosId: employments.getEmploymentByUserOrgPosId,
    async setEmployment(userId: number, posId: number, orgId: number) {
      await employments.setEmployment(userId, posId, orgId);
    },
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
