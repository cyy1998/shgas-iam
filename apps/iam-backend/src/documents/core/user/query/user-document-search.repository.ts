import type { DbClient } from "@backend/platform/db";
import { userDocuments as table } from "@backend/platform/db/schema/public";
import type { UserDocument } from "@iam/contracts-core";
import type { DocumentPage, DocumentSelectionPlan, DocumentSort } from "@iam/contracts-directory";
import { sql } from "drizzle-orm";
import { readDirectoryResults } from "../../query/directory-page";
import { currentVisibleUserDocument } from "./current-document";
import { compileParsedUserDocumentFilter, type ParsedUserDocumentFilter } from "./user-document.filter";
import { selectUserDocumentFields, userScalarColumns } from "./user-document-search.projection";

export const USER_DOCUMENT_RESULT_LIMIT = 500;

export function createUserDocumentSearchRepository(db: DbClient) {
  return {
    async searchCurrentDocuments(
      filter: ParsedUserDocumentFilter | undefined,
      authenticatedClientCode: string,
      sort: DocumentSort | undefined,
      pagination: DocumentPage | undefined,
      plan: DocumentSelectionPlan<UserDocument>,
      startQuery?: () => void,
    ) {
      startQuery?.();
      const selection = selectUserDocumentFields(plan, authenticatedClientCode);
      const where =
        filter === undefined
          ? currentVisibleUserDocument
          : sql`${currentVisibleUserDocument} AND ${compileParsedUserDocumentFilter(filter, authenticatedClientCode)}`;
      const order =
        sort === undefined
          ? []
          : sort.map(({ field, direction }) => ({
              column: userScalarColumns[field as keyof typeof userScalarColumns],
              direction,
            }));
      return await readDirectoryResults(db, {
        table,
        id: table.userId,
        where,
        order,
        selection,
        pagination,
        resultLimit: USER_DOCUMENT_RESULT_LIMIT,
      });
    },
  };
}

export type UserDocumentSearchRepository = ReturnType<typeof createUserDocumentSearchRepository>;
