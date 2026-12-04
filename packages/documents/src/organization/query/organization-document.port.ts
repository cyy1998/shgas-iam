import type { DocumentPage, DocumentSelectionPlan, DocumentSort } from "@iam/contracts-directory";
import type { OrganizationDocumentRow } from "../columns";
import type { OrganizationDocument } from "../schema";
import type { ParsedOrganizationDocumentFilter } from "./organization-document.filter";

export const ORGANIZATION_DOCUMENT_RESULT_LIMIT = 500;

export interface OrganizationDocumentQueryRepositoryPort {
  readonly searchCurrentDocuments: (
    filter: ParsedOrganizationDocumentFilter | undefined,
    sort: DocumentSort | undefined,
    pagination: DocumentPage | undefined,
    selection: DocumentSelectionPlan<OrganizationDocument>,
    startQuery?: () => void,
  ) => Promise<{ readonly rows: readonly Record<string, unknown>[]; readonly total: number }>;
  readonly getCurrentDocumentByCode: (code: string, startQuery?: () => void) => Promise<OrganizationDocumentRow | null>;
}
