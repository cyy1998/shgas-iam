import type { DbClient } from "@backend/platform/db";
import { userDocuments } from "@backend/platform/db/schema/public";
import { and, asc, eq, sql } from "drizzle-orm";
import { DirectoryIntegrityError } from "../../query/directory-search";
import { USER_DOCUMENT_SCHEMA_VERSION } from "../document";
import { publishedUserDocumentColumns } from "../publication/user-document-columns";
export function createInternalUserDocumentQueryRepository(db: DbClient) {
  return {
    async getCurrentByUsername(username: string, startQuery?: () => void) {
      startQuery?.();
      const rows = await db
        .select(publishedUserDocumentColumns)
        .from(userDocuments)
        .where(
          and(
            eq(userDocuments.schemaVersion, USER_DOCUMENT_SCHEMA_VERSION),
            sql`${userDocuments.searchVisible}`,
            eq(userDocuments.username, username),
          ),
        )
        .orderBy(asc(userDocuments.userId))
        .limit(2);
      if (rows.length > 1) throw new DirectoryIntegrityError("username");
      return rows[0] ?? null;
    },
  };
}
export type InternalUserDocumentQueryRepository = ReturnType<typeof createInternalUserDocumentQueryRepository>;
