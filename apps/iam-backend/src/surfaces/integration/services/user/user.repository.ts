import type { UserCreateDto } from "@backend/directory/domain/user";
import { createUserRepository as createDirectoryUserRepository } from "@backend/directory/repositories/user.repository";
import type { DbClient } from "@backend/platform/db";
import { sql } from "drizzle-orm";

export function createUserRepository(db: DbClient) {
  const shared = createDirectoryUserRepository(db);
  return {
    getUserByMobile: shared.getUserByMobile,
    async setUser(data: UserCreateDto & { subjectIdentifier: string }) {
      return (await shared.setUser(data, "registration"))!;
    },
    async lockPurveyorContactMobile(mobile: string) {
      await db.execute(sql`
        select pg_advisory_xact_lock(
          hashtextextended(${`iam:purveyor-contact:${mobile}`}, 0::bigint)
        )
      `);
    },
  };
}
