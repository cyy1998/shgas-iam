import { type DocumentPage, type DocumentSort, userDocumentSorting } from "@iam/contracts";
import type { DbClient } from "@iam/db";
import { userDocuments as table } from "@iam/db/schema";
import { sql } from "drizzle-orm";
import { directoryOrderBy, readDirectoryPage } from "../../query/directory-page";
import { USER_DOCUMENT_SCHEMA_VERSION } from "../document";
import { compileUserDocumentFilter } from "../document-query";
import { type PublishedUserDocumentRow, publishedUserDocumentColumns } from "../publication/user-document-columns";
import { USER_DOCUMENT_RESULT_LIMIT, type UserDocumentSearchRepositoryPort } from "./user-document-search.port";

const visible = sql`${table.searchVisible} AND ${table.schemaVersion} = ${USER_DOCUMENT_SCHEMA_VERSION}`;
const scalarColumns = {
  subjectIdentifier: table.subjectIdentifier,
  username: table.username,
  name: table.name,
  mobile: table.mobile,
  wxId: table.wxId,
  userType: table.userType,
  status: table.status,
};

export function createUserDocumentSearchRepository(db: DbClient) {
  return {
    async searchCurrentDocuments(
      filter: unknown,
      authenticatedClientCode: string,
      sort?: DocumentSort,
      pagination?: DocumentPage,
    ) {
      const where =
        filter === undefined
          ? visible
          : sql`${visible} AND ${compileUserDocumentFilter(filter, authenticatedClientCode)}`;
      const order =
        sort === undefined
          ? []
          : userDocumentSorting.parse(sort).map(({ field, direction }) => ({
              column: scalarColumns[field as keyof typeof scalarColumns],
              direction,
            }));
      if (pagination !== undefined) {
        const page = await readDirectoryPage(db, {
          table,
          id: table.userId,
          where,
          order,
          pagination,
          selection: publishedUserDocumentColumns,
        });
        const rows = page.rows.map(
          ({ pageDocumentId: _id, pageTotal: _total, ...row }) => row as PublishedUserDocumentRow,
        );
        return { rows, total: page.total };
      }
      const rows = await db
        .select(publishedUserDocumentColumns)
        .from(table)
        .where(where)
        .orderBy(...directoryOrderBy(order, table.userId))
        .limit(USER_DOCUMENT_RESULT_LIMIT + 1);
      return { rows, total: rows.length };
    },
  } satisfies UserDocumentSearchRepositoryPort;
}

export type UserDocumentSearchRepository = ReturnType<typeof createUserDocumentSearchRepository>;
