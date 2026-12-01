import { OrganizationDocumentUnavailableError } from "@iam/documents/organization";
import {
  InternalUserDocumentDetailIntegrityError,
  InternalUserDocumentSearchUnavailableError,
} from "@iam/documents/user";
import { UserDocumentSearchUnavailableError } from "@iam/documents/user/query";

export function describeDirectoryReadError(error: Error) {
  if (
    !(error instanceof UserDocumentSearchUnavailableError) &&
    !(error instanceof InternalUserDocumentSearchUnavailableError) &&
    !(error instanceof InternalUserDocumentDetailIntegrityError) &&
    !(error instanceof OrganizationDocumentUnavailableError)
  ) {
    return undefined;
  }

  const { diagnostic } = error;
  if (diagnostic === undefined) return {};
  const { failureStage, sqlState, errorClass, documentId, failurePath } = diagnostic;
  return { failureStage, sqlState, errorClass, documentId, failurePath };
}
