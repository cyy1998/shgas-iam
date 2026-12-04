import { ClientCodeSchema } from "@iam/contracts-core";
import { resolveDocumentPagination, userDocumentSelection } from "@iam/contracts-directory";
import { searchDirectory } from "../../query/directory-search";
import { type ParsedUserDocumentSearchRequest, UserDocumentSearchRequestSchema } from "../document-query";
import {
  UserDocumentFilterValidationError,
  UserDocumentSearchResultTooLargeError,
  UserDocumentSearchUnavailableError,
} from "./user-document-search.error";
import { prepareUserDocumentProjection } from "./user-document-search.projection";
import type { UserDocumentSearchRepository } from "./user-document-search.repository";
import { USER_DOCUMENT_RESULT_LIMIT } from "./user-document-search.repository";
export interface UserDocumentSearchServiceDeps {
  readonly documentRepository: UserDocumentSearchRepository;
}
export function createUserDocumentSearchService(deps: UserDocumentSearchServiceDeps) {
  async function searchParsedDocuments(
    request: ParsedUserDocumentSearchRequest,
    authenticatedClientCode: string,
    startQuery?: () => void,
  ) {
    const pagination = resolveDocumentPagination(request);
    const { filter, select, sort } = request;
    const plan = userDocumentSelection.compileParsedSelection(select);
    const project = prepareUserDocumentProjection(plan);
    return await searchDirectory({
      pagination,
      resultLimit: USER_DOCUMENT_RESULT_LIMIT,
      read: () => {
        const clientCode = ClientCodeSchema.parse(authenticatedClientCode);
        return deps.documentRepository.searchCurrentDocuments(filter, clientCode, sort, pagination, plan, startQuery);
      },
      project,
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
  };
}
export type UserDocumentSearchService = ReturnType<typeof createUserDocumentSearchService>;
