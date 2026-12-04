import type { UserDocument } from "@iam/contracts-core";
import type { DocumentPage, DocumentSelectionPlan, DocumentSort } from "@iam/contracts-directory";
import type { ParsedUserDocumentFilter } from "./user-document.filter";
export const USER_DOCUMENT_RESULT_LIMIT = 500;
export interface UserDocumentSearchRepositoryPort {
  searchCurrentDocuments: (
    filter: ParsedUserDocumentFilter | undefined,
    authenticatedClientCode: string,
    sort: DocumentSort | undefined,
    pagination: DocumentPage | undefined,
    selection: DocumentSelectionPlan<UserDocument>,
    startQuery?: () => void,
  ) => Promise<{ rows: readonly Record<string, unknown>[]; total: number }>;
}
