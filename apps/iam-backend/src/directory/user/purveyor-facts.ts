import type { UserCreateDto } from "@backend/directory/domain/user";
import type { DbClient, SqlSession } from "@backend/platform/db";
import { firstRow } from "@backend/platform/db/query-utils";
import { users } from "@backend/platform/db/schema/public";
import { eq, sql } from "@backend/platform/db/sql";
import { UserStatus } from "@iam/contracts-core";
import { rethrowUserWriteError } from "./internal/records";

async function lockPurveyorContactMobile(db: SqlSession, mobile: string) {
  await db.execute(sql`
    select pg_advisory_xact_lock(
      hashtextextended(${`iam:purveyor-contact:${mobile}`}, 0::bigint)
    )
  `);
}

export function bindPurveyorUserFacts(db: SqlSession) {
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
