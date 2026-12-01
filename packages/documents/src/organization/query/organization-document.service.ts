import { organizationDocumentSelection, resolveDocumentPagination } from "@iam/contracts";
import { DirectoryIntegrityError, describeDirectoryReadFailure, searchDirectory } from "../../query/directory-search";
import { type OrganizationDocumentRow, parseOrganizationDocumentRow } from "../columns";
import {
  OrganizationDirectoryNotFoundError,
  OrganizationDocumentFilterValidationError,
  OrganizationDocumentResultTooLargeError,
  OrganizationDocumentUnavailableError,
} from "./organization-document.error";
import { OrganizationDocumentRequestSchema } from "./organization-document.filter";
import {
  ORGANIZATION_DOCUMENT_RESULT_LIMIT,
  type OrganizationDocumentQueryRepositoryPort,
} from "./organization-document.port";
import { projectOrganizationFields } from "./organization-document.projection";

export function createOrganizationDocumentQueryService(deps: {
  readonly repository: OrganizationDocumentQueryRepositoryPort;
}) {
  return {
    async getByCode(code: string) {
      let row: OrganizationDocumentRow | null;
      try {
        row = await deps.repository.getCurrentDocumentByCode(code);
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
    async search(input: unknown) {
      const request = OrganizationDocumentRequestSchema.safeParse(input);
      if (!request.success) throw new OrganizationDocumentFilterValidationError();
      const { filter, sort, select } = request.data;
      const pagination = resolveDocumentPagination(request.data);
      const plan = organizationDocumentSelection.compileSelection(select);
      return await searchDirectory({
        pagination,
        resultLimit: ORGANIZATION_DOCUMENT_RESULT_LIMIT,
        read: () => deps.repository.searchCurrentDocuments(filter, sort, pagination, plan),
        project: (row) => projectOrganizationFields(row, plan),
        unavailable: (failure) => new OrganizationDocumentUnavailableError(failure),
        resultTooLarge: () => new OrganizationDocumentResultTooLargeError(),
      });
    },
  };
}

export type OrganizationDocumentQueryService = ReturnType<typeof createOrganizationDocumentQueryService>;
