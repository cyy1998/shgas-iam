import type { DbClient } from "@backend/platform/db";
import { organizationDocuments as table } from "@backend/platform/db/schema/public";
import { and, asc, eq, sql } from "drizzle-orm";
import { directoryOrderBy, readDirectoryPage } from "../../query/directory-page";
import { DirectoryIntegrityError } from "../../query/directory-search";
import { organizationDocumentRowSelection } from "../columns";
import { ORGANIZATION_DOCUMENT_SCHEMA_VERSION } from "../schema";
import { compileOrganizationDocumentFilter } from "./organization-document.filter";
import {
  ORGANIZATION_DOCUMENT_RESULT_LIMIT,
  type OrganizationDocumentQueryRepositoryPort,
} from "./organization-document.port";
import { organizationScalarColumns, selectOrganizationFields } from "./organization-document.projection";

const visible = sql`${table.searchVisible} AND ${table.schemaVersion} = ${ORGANIZATION_DOCUMENT_SCHEMA_VERSION}`;

export function createOrganizationDocumentQueryRepository(db: DbClient): OrganizationDocumentQueryRepositoryPort {
  return {
    async getCurrentDocumentByCode(code, startQuery) {
      startQuery?.();
      const rows = await db
        .select(organizationDocumentRowSelection)
        .from(table)
        .where(and(visible, eq(table.code, code)))
        .orderBy(asc(table.organizationId))
        .limit(2);
      if (rows.length > 1) throw new DirectoryIntegrityError("code");
      return rows[0] ?? null;
    },
    async searchCurrentDocuments(filter, sort, pagination, plan, startQuery) {
      startQuery?.();
      const condition =
        filter === undefined ? visible : sql`${visible} AND ${compileOrganizationDocumentFilter(filter)}`;
      const order =
        sort?.map(({ field, direction }) => ({
          column: organizationScalarColumns[field as keyof typeof organizationScalarColumns],
          direction,
        })) ?? [];
      const selection = selectOrganizationFields(plan);
      if (pagination !== undefined) {
        return await readDirectoryPage(db, {
          table,
          id: table.organizationId,
          where: condition,
          order,
          pagination,
          selection,
        });
      }
      const rows = await db
        .select(selection)
        .from(table)
        .where(condition)
        .orderBy(...directoryOrderBy(order, table.organizationId))
        .limit(ORGANIZATION_DOCUMENT_RESULT_LIMIT + 1);
      return { rows, total: rows.length };
    },
  };
}
