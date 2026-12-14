import { UserNotFoundError } from "@backend/directory/domain/user";
import { userDocuments } from "@backend/platform/db/schema/public";
import { ClientCodeSchema, type UserDocument } from "@iam/contracts-core";
import { resolveDocumentPagination, userDocumentSelection } from "@iam/contracts-directory";
import { and, asc, eq, sql } from "drizzle-orm";
import { readDirectoryResults } from "../../query/directory-page";
import {
  DirectoryIntegrityError,
  type DirectoryQuerySource,
  describeDirectoryReadFailure,
  searchDirectory,
  toDirectoryQueryRunner,
} from "../../query/directory-search";
import { clientRoleBucketKey } from "../document";
import { mergeEmploymentRoles } from "../document-projection";
import { type ParsedUserDocumentSearchRequest, UserDocumentSearchRequestSchema } from "../document-query";
import {
  type PublishedUserDocumentRow,
  parseUserDocumentColumns,
  publishedUserDocumentColumns,
} from "../publication/user-document-columns";
import { currentVisibleUserDocument } from "./current-document";
import {
  InternalUserDocumentDetailIntegrityError,
  InternalUserDocumentSearchUnavailableError,
} from "./internal-user-query.error";
import { compileParsedUserDocumentFilter } from "./user-document.filter";
import {
  UserDocumentFilterValidationError,
  UserDocumentSearchResultTooLargeError,
  UserDocumentSearchUnavailableError,
} from "./user-document-search.error";
import {
  prepareUserDocumentProjection,
  selectUserDocumentFields,
  userScalarColumns,
} from "./user-document-search.projection";

export const USER_DOCUMENT_RESULT_LIMIT = 500;

export function createInternalUserDocumentQuery(source: DirectoryQuerySource) {
  const runQuery = toDirectoryQueryRunner(source);

  async function searchParsedDocuments(request: ParsedUserDocumentSearchRequest, authenticatedClientCode: string) {
    const { filter, select, sort } = request;
    const pagination = resolveDocumentPagination(request);
    const plan = userDocumentSelection.compileParsedSelection(select);
    return await searchDirectory({
      pagination,
      resultLimit: USER_DOCUMENT_RESULT_LIMIT,
      read: () => {
        const clientCode = ClientCodeSchema.parse(authenticatedClientCode);
        const selection = selectUserDocumentFields(plan, clientCode);
        const where =
          filter === undefined
            ? currentVisibleUserDocument
            : sql`${currentVisibleUserDocument} AND ${compileParsedUserDocumentFilter(filter, clientCode)}`;
        const order =
          sort?.map(({ field, direction }) => ({
            column: userScalarColumns[field as keyof typeof userScalarColumns],
            direction,
          })) ?? [];
        return runQuery((db) =>
          readDirectoryResults(db, {
            table: userDocuments,
            id: userDocuments.userId,
            where,
            order,
            selection,
            pagination,
            resultLimit: USER_DOCUMENT_RESULT_LIMIT,
          }),
        );
      },
      project: prepareUserDocumentProjection(plan),
      unavailable: (failure) => new UserDocumentSearchUnavailableError(failure),
      resultTooLarge: () => new UserDocumentSearchResultTooLargeError(),
    });
  }

  return {
    searchParsedDocuments,
    async searchDocuments(input: unknown, authenticatedClientCode: string) {
      const request = UserDocumentSearchRequestSchema.safeParse(input);
      if (!request.success) throw new UserDocumentFilterValidationError();
      return await searchParsedDocuments(request.data, authenticatedClientCode);
    },
    async getDetailByUsername(username: string, authenticatedClientCode: string) {
      const where = and(currentVisibleUserDocument, eq(userDocuments.username, username));
      const order = asc(userDocuments.userId);
      let row: PublishedUserDocumentRow | null;
      try {
        const rows = await runQuery(async (db) =>
          db.select(publishedUserDocumentColumns).from(userDocuments).where(where).orderBy(order).limit(2),
        );
        if (rows.length > 1) throw new DirectoryIntegrityError("username");
        row = rows[0] ?? null;
      } catch (error) {
        throw new InternalUserDocumentSearchUnavailableError(describeDirectoryReadFailure(error, "query"));
      }

      if (row === null) throw new UserNotFoundError("当前用户目录不可见");
      try {
        const { row: validated } = parseUserDocumentColumns(row);
        if (!validated.searchVisible) throw new DirectoryIntegrityError("searchVisible", validated.userId);
        const key = clientRoleBucketKey(ClientCodeSchema.parse(authenticatedClientCode));
        const {
          subjectIdentifier,
          username: validUsername,
          name,
          mobile,
          wxId,
          userType,
          status,
          customAttributes,
          publicEmployments,
          employmentRoles: { global, clients },
        } = validated;
        const clientRoles = Object.hasOwn(clients, key) ? clients[key] : undefined;
        const employments = publicEmployments.map((employment, index) => ({
          ...employment,
          roles: mergeEmploymentRoles(clientRoles?.[index], global[index] ?? []),
        }));
        return {
          subjectIdentifier,
          username: validUsername,
          name,
          mobile,
          wxId,
          userType,
          status,
          ...(customAttributes === null ? {} : { customAttributes }),
          employments,
        } satisfies UserDocument;
      } catch (error) {
        const integrity =
          error instanceof DirectoryIntegrityError ? error : new DirectoryIntegrityError("document", row.userId, error);
        throw new InternalUserDocumentDetailIntegrityError(describeDirectoryReadFailure(integrity, "integrity"));
      }
    },
  };
}

export type InternalUserDocumentQuery = ReturnType<typeof createInternalUserDocumentQuery>;
