import type { DelegationService } from "@backend/directory/delegation";
import type { DbClient } from "@backend/platform/db";
import { users } from "@backend/platform/db/schema/public";
import type { PublicDelegationDependencies } from "@backend/surfaces/integration/routes/delegations/delegation.handlers";
import { eq } from "drizzle-orm";

/** The public middleware already owns Subject Access; this reader only maps the permitted identity. */
export function createPublicDelegationDependencies(
  db: DbClient,
  delegation: DelegationService,
): PublicDelegationDependencies {
  return {
    delegation,
    resolveAccount: async (subjectIdentifier) =>
      (
        await db
          .select({ id: users.id, username: users.username })
          .from(users)
          .where(eq(users.subjectIdentifier, subjectIdentifier))
      )[0] ?? null,
  };
}
