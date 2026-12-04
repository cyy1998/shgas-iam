import { OrganizationDocumentUnavailableError } from "@backend/documents/core/organization";
import {
  InternalUserDocumentDetailIntegrityError,
  InternalUserDocumentSearchUnavailableError,
} from "@backend/documents/core/user";
import { UserDocumentSearchUnavailableError } from "@backend/documents/core/user/query";

export function describeDirectoryReadError(error: Error) {
  if (
    !(error instanceof UserDocumentSearchUnavailableError) &&
    !(error instanceof InternalUserDocumentSearchUnavailableError) &&
    !(error instanceof InternalUserDocumentDetailIntegrityError) &&
    !(error instanceof OrganizationDocumentUnavailableError)
  ) {
    return undefined;
  }

  const { failureStage, sqlState, errorClass, documentId, failurePath } = error.diagnostic;
  return { failureStage, sqlState, errorClass, documentId, failurePath };
}

export function redactDirectoryLogPath(path: string, method: string) {
  if (method !== "GET" && method !== "HEAD") return undefined;
  const match = /^(\/(?:api\/iam\/)?internal\/)(users|organizations)\/[^/]+\/?$/u.exec(path);
  if (!match) return undefined;
  const [, prefix, resource] = match;
  return `${prefix}${resource}/:${resource === "users" ? "username" : "orgCode"}`;
}
