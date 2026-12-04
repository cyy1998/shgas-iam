import type { UserCreateDto } from "@backend/directory/domain/user";
import { createPurveyorEmploymentStore } from "@backend/directory/employment/internal/relationship";
import { readEnabledOrganizationByCode } from "@backend/directory/organization/internal/records";
import { findPositionByCode } from "@backend/directory/position/internal/lookup";
import type { Database, DbClient } from "@backend/platform/db";
import { firstRow } from "@backend/platform/db/query-utils";
import { users } from "@backend/platform/db/schema/public";
import { eq, sql } from "@backend/platform/db/sql";
import type { SqlSession } from "@backend/platform/unit-of-work";
import { createUserStore } from "./internal/records";

export async function getActivePurveyorContact(db: Database | SqlSession, mobile: string) {
  const user = await createUserStore(db).getUserByMobile(mobile);
  return user === null ? null : { id: user.id };
}

async function lockPurveyorContactMobile(db: SqlSession, mobile: string) {
  await db.execute(sql`
    select pg_advisory_xact_lock(
      hashtextextended(${`iam:purveyor-contact:${mobile}`}, 0::bigint)
    )
  `);
}

export function bindPurveyorFacts(db: SqlSession) {
  const users = createUserStore(db);
  const employments = createPurveyorEmploymentStore(db);
  return {
    lockPurveyorContactMobile: (mobile: string) => lockPurveyorContactMobile(db, mobile),
    getUserByMobile: (mobile: string) => getActivePurveyorContact(db, mobile),
    async setUser(input: UserCreateDto & { subjectIdentifier: string }) {
      const user = (await users.setUser(input, "registration"))!;
      return { id: user.id };
    },
    async getOrganizationByCode(code: string) {
      const organization = await readEnabledOrganizationByCode(db, code);
      return organization === null ? null : { id: organization.id };
    },
    async getPositionByCode(code: string) {
      const position = await findPositionByCode(db, code, { enabledOnly: true });
      return position === null ? null : { id: position.id };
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
