import { UserDocumentFilterValidationError, UserDocumentSearchRequestSchema } from "@backend/documents/core/user/query";
import { createFilterTransportSchemas } from "@backend/documents/filter-engine";
import { DocumentPaginationSchema, userDocumentSelection, userDocumentSorting } from "@iam/contracts-directory";
import { parseDirectorySearchBody } from "../_directory-search-body";

const transportSchemas = createFilterTransportSchemas({
  annotateExpression: (schema) => schema.openapi("UserDocumentFilterExpression"),
});

export const UserDocumentSearchTransportRequest = "UserDocumentSearchRequest";

export const UserDocumentSearchTransportRequestSchema = DocumentPaginationSchema.safeExtend({
  filter: transportSchemas.budgetedSchema.optional(),
  select: userDocumentSelection.selectSchema.optional(),
  sort: userDocumentSorting.sortSchema.optional(),
}).strict();

export const UserDocumentSearchBodySchema = parseDirectorySearchBody({
  request: UserDocumentSearchRequestSchema,
  transport: UserDocumentSearchTransportRequestSchema,
  component: UserDocumentSearchTransportRequest,
  validationError: () => new UserDocumentFilterValidationError(),
});
