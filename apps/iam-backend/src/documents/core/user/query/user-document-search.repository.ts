import type { DbClient } from "@backend/platform/db";
import { userDocuments as table } from "@backend/platform/db/schema/public";
import type { UserDocument } from "@iam/contracts-core";
import type { DocumentPage, DocumentSelectionPlan, DocumentSort } from "@iam/contracts-directory";
import { sql } from "drizzle-orm";
import { directoryOrderBy, readDirectoryPage } from "../../query/directory-page";
import { USER_DOCUMENT_SCHEMA_VERSION } from "../document";
import { compileParsedUserDocumentFilter, type ParsedUserDocumentFilter } from "./user-document.filter";
import { USER_DOCUMENT_RESULT_LIMIT, type UserDocumentSearchRepositoryPort } from "./user-document-search.port";
import { selectUserDocumentFields, userScalarColumns } from "./user-document-search.projection";

const visible = sql`${table.searchVisible} AND ${table.schemaVersion} = ${USER_DOCUMENT_SCHEMA_VERSION}`;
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
          ? visible
          : sql`${visible} AND ${compileParsedUserDocumentFilter(filter, authenticatedClientCode)}`;
      const order =
        sort === undefined
          ? []
          : sort.map(({ field, direction }) => ({
              column: userScalarColumns[field as keyof typeof userScalarColumns],
              direction,
            }));
      if (pagination !== undefined) {
        return await readDirectoryPage(db, {
          table,
          id: table.userId,
          where,
          order,
          pagination,
          selection,
        });
      }
      const rows = await db
        .select(selection)
        .from(table)
        .where(where)
        .orderBy(...directoryOrderBy(order, table.userId))
        .limit(USER_DOCUMENT_RESULT_LIMIT + 1);
      return { rows, total: rows.length };
    },
  } satisfies UserDocumentSearchRepositoryPort;
}

export type UserDocumentSearchRepository = ReturnType<typeof createUserDocumentSearchRepository>;
