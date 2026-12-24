import type { ApplicationAdmissionInput, ApplicationAdmissionResult } from "@iam/contracts-core";
import { parseUserDocumentFilter } from "@iam/contracts-core/document-filter";
import { evaluateFilter } from "../../filter-engine/testing/filter-eval";
import { projectPublishedUserDocument } from "../user/document-projection";

export function evaluateUserDocumentAdmission(
  { clientCode, subjectIdentifier, filter }: ApplicationAdmissionInput,
  publication: unknown,
): ApplicationAdmissionResult {
  try {
    const parsed = parseUserDocumentFilter(filter);
    const document = projectPublishedUserDocument(publication, clientCode);
    if (!document) return "unavailable";
    // UUID lookups are case-insensitive, but the filter sees the canonical column value.
    const canonicalSubject = document.subjectIdentifier.toLowerCase();
    if (canonicalSubject !== subjectIdentifier.toLowerCase()) return "unavailable";
    return evaluateFilter(parsed, { ...document, subjectIdentifier: canonicalSubject }) ? "match" : "no-match";
  } catch {
    return "unavailable";
  }
}
