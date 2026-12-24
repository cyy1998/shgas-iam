import { ClientCodeSchema } from "@iam/contracts-core";
import { parseUserDocumentFilter, UserDocumentParsedFilterSchema } from "@iam/contracts-core/document-filter";
import { DocumentPaginationSchema, userDocumentSelection, userDocumentSorting } from "@iam/contracts-directory";
import type { z } from "zod";
import { compileParsedUserDocumentFilter } from "./query/user-document.filter";

export { type UserDocumentFilter, UserDocumentFilterSchema } from "@iam/contracts-core/document-filter";
export { projectPublishedUserDocument, projectUserDocument } from "./document-projection";
export const UserDocumentSearchRequestSchema = DocumentPaginationSchema.safeExtend({
  filter: UserDocumentParsedFilterSchema.optional(),
  select: userDocumentSelection.parsedSelectSchema.optional(),
  sort: userDocumentSorting.sortSchema.optional(),
})
  .strict()
  .brand<"UserDocumentSearchRequest">();
export type ParsedUserDocumentSearchRequest = z.output<typeof UserDocumentSearchRequestSchema>;

/** The Client is supplied by authentication, never by the Filter AST. */
export function compileUserDocumentFilter(filter: unknown, clientCode: string) {
  return compileParsedUserDocumentFilter(parseUserDocumentFilter(filter), ClientCodeSchema.parse(clientCode));
}
