import { z } from "@hono/zod-openapi";
import { DocumentPaginationSchema, userDocumentSelection, userDocumentSorting } from "@iam/contracts";
import { UserDocumentFilterValidationError, UserDocumentSearchRequestSchema } from "@iam/documents/user/query";
import { createFilterTransportSchemas } from "@iam/filter-engine";

const transportSchemas = createFilterTransportSchemas({
  annotateExpression: (schema) => schema.openapi("UserDocumentFilterExpression"),
});

export const UserDocumentSearchTransportRequest = "UserDocumentSearchRequest";

export const UserDocumentSearchTransportRequestSchema = DocumentPaginationSchema.safeExtend({
  filter: transportSchemas.budgetedSchema.optional(),
  select: userDocumentSelection.selectSchema.optional(),
  sort: userDocumentSorting.sortSchema.optional(),
}).strict();

// Preserve the transport validation envelope on malformed requests. Semantic validation and
// normalization run once for accepted requests; OpenAPI still describes the generic AST.
export const UserDocumentSearchBodySchema = z
  .unknown()
  .transform((input, context) => {
    const parsed = UserDocumentSearchRequestSchema.safeParse(input);
    if (parsed.success) return parsed.data;
    const transport = UserDocumentSearchTransportRequestSchema.safeParse(input);
    if (transport.success) throw new UserDocumentFilterValidationError();
    // The issues have already been finalized by the transport schema.
    for (const issue of transport.error.issues) context.issues.push(issue as (typeof context.issues)[number]);
    return z.NEVER;
  })
  .meta({ $ref: `#/components/schemas/${UserDocumentSearchTransportRequest}` });
