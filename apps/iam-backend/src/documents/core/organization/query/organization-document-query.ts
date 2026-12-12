import { organizationDocuments as table } from "@backend/platform/db/schema/public";
import { organizationDocumentSelection, resolveDocumentPagination } from "@iam/contracts-directory";
import { and, asc, eq, sql } from "drizzle-orm";
import { readDirectoryResults } from "../../query/directory-page";
import {
  DirectoryIntegrityError,
  type DirectoryQuerySource,
  describeDirectoryReadFailure,
  searchDirectory,
  toDirectoryQueryRunner,
} from "../../query/directory-search";
import {
  type OrganizationDocumentRow,
  organizationDocumentRowSelection,
  parseOrganizationDocumentRow,
} from "../columns";
import { ORGANIZATION_DOCUMENT_SCHEMA_VERSION } from "../schema";
import {
  OrganizationDirectoryNotFoundError,
  OrganizationDocumentFilterValidationError,
  OrganizationDocumentResultTooLargeError,
  OrganizationDocumentUnavailableError,
} from "./organization-document.error";
import {
  compileOrganizationDocumentFilter,
  OrganizationDocumentRequestSchema,
  type ParsedOrganizationDocumentRequest,
} from "./organization-document.filter";
import {
  organizationScalarColumns,
  projectOrganizationFields,
  selectOrganizationFields,
} from "./organization-document.projection";

export const ORGANIZATION_DOCUMENT_RESULT_LIMIT = 500;

const visible = sql`${table.searchVisible} AND ${table.schemaVersion} = ${ORGANIZATION_DOCUMENT_SCHEMA_VERSION}`;

export function createOrganizationDocumentQuery(source: DirectoryQuerySource) {
  const runQuery = toDirectoryQueryRunner(source);

  async function searchParsed(request: ParsedOrganizationDocumentRequest) {
    const { filter, sort, select } = request;
    const pagination = resolveDocumentPagination(request);
    const plan = organizationDocumentSelection.compileParsedSelection(select);
    return await searchDirectory({
      pagination,
      resultLimit: ORGANIZATION_DOCUMENT_RESULT_LIMIT,
      read: () => {
        const where = filter === undefined ? visible : sql`${visible} AND ${compileOrganizationDocumentFilter(filter)}`;
        const order =
          sort?.map(({ field, direction }) => ({
            column: organizationScalarColumns[field as keyof typeof organizationScalarColumns],
            direction,
          })) ?? [];
        const selection = selectOrganizationFields(plan);
        return runQuery((db) =>
          readDirectoryResults(db, {
            table,
            id: table.organizationId,
            where,
            order,
            selection,
            pagination,
            resultLimit: ORGANIZATION_DOCUMENT_RESULT_LIMIT,
          }),
        );
      },
      project: (row) => projectOrganizationFields(row, plan),
      unavailable: (failure) => new OrganizationDocumentUnavailableError(failure),
      resultTooLarge: () => new OrganizationDocumentResultTooLargeError(),
    });
  }

  return {
    searchParsed,
    async search(input: unknown) {
      const request = OrganizationDocumentRequestSchema.safeParse(input);
      if (!request.success) throw new OrganizationDocumentFilterValidationError();
      return await searchParsed(request.data);
    },
    async getByCode(code: string) {
      const where = and(visible, eq(table.code, code));
      const order = asc(table.organizationId);
      let row: OrganizationDocumentRow | null;
      try {
        const rows = await runQuery(async (db) =>
          db.select(organizationDocumentRowSelection).from(table).where(where).orderBy(order).limit(2),
        );
        if (rows.length > 1) throw new DirectoryIntegrityError("code");
        row = rows[0] ?? null;
      } catch (error) {
        throw new OrganizationDocumentUnavailableError(describeDirectoryReadFailure(error, "query"));
      }
      if (row === null) throw new OrganizationDirectoryNotFoundError();
      try {
        const document = parseOrganizationDocumentRow(row);
        if (document === null) throw new DirectoryIntegrityError("searchVisible", row.organizationId);
        return document;
      } catch (error) {
        const integrity =
          error instanceof DirectoryIntegrityError
            ? error
            : new DirectoryIntegrityError("document", row.organizationId, error);
        throw new OrganizationDocumentUnavailableError(describeDirectoryReadFailure(integrity, "integrity"));
      }
    },
  };
}

export type OrganizationDocumentQuery = ReturnType<typeof createOrganizationDocumentQuery>;
