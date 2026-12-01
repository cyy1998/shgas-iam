import { DocumentPaginationSchema, userDocumentSelection, userDocumentSorting } from "@iam/contracts";
import { createFilterTransportSchemas } from "@iam/filter-engine";

const transportSchemas = createFilterTransportSchemas({
  annotateExpression: (schema) => schema.openapi("UserDocumentFilterExpression"),
});

export const UserDocumentSearchTransportRequestSchema = DocumentPaginationSchema.safeExtend({
  filter: transportSchemas.budgetedSchema.optional(),
  select: userDocumentSelection.selectSchema.optional(),
  sort: userDocumentSorting.sortSchema.optional(),
})
  .strict()
  .openapi("UserDocumentSearchRequest");
