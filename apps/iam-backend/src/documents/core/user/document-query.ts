import type { UserDocument } from "@iam/contracts-core";
import { ClientCodeSchema, UserDocumentSchema } from "@iam/contracts-core";
import { DocumentPaginationSchema, userDocumentSelection, userDocumentSorting } from "@iam/contracts-directory";
import type { z } from "zod";
import type { StoredUserDocument } from "./document";
import { clientRoleBucketKey, PublishedUserDocumentSchema, StoredUserDocumentSchema } from "./document";
import {
  compileParsedUserDocumentFilter,
  parseUserDocumentFilter,
  UserDocumentParsedFilterSchema,
} from "./query/user-document.filter";
import { mergeEmploymentRoles } from "./query/user-document-search.projection";

export { type UserDocumentFilter, UserDocumentFilterSchema } from "./query/user-document.filter";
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

function projectStoredUserDocument(document: StoredUserDocument, clientCode: string): UserDocument {
  const clientKey = clientRoleBucketKey(clientCode);
  return UserDocumentSchema.parse({
    ...document,
    employments: document.employments.map((employment) => ({
      isPrimary: employment.isPrimary,
      organization: employment.organization,
      position: employment.position,
      responsibilities: employment.responsibilities,
      roles: mergeEmploymentRoles(
        Object.hasOwn(employment.clientRoles, clientKey) ? employment.clientRoles[clientKey] : undefined,
        employment.globalRoles,
      ),
    })),
  });
}

export function projectUserDocument(input: StoredUserDocument, clientCode: string): UserDocument {
  ClientCodeSchema.parse(clientCode);
  return projectStoredUserDocument(StoredUserDocumentSchema.parse(input), clientCode);
}

export function projectPublishedUserDocument(input: unknown, clientCode: string): UserDocument | null {
  const { document } = PublishedUserDocumentSchema.parse(input);
  if (document === null) return null;
  ClientCodeSchema.parse(clientCode);
  return projectStoredUserDocument(document, clientCode);
}
