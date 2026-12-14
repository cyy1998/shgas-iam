import type { DbClient } from "@backend/platform/db";
import { userDocuments } from "@backend/platform/db/schema/public";
import { type ApplicationAdmissionInput, type ApplicationAdmissionResult, ClientCodeSchema } from "@iam/contracts-core";
import { and, eq, sql } from "drizzle-orm";
import { USER_DOCUMENT_SCHEMA_VERSION } from "./document";
import {
  authoritativeUserDocumentColumns,
  validateLiveUserDocumentAuthority,
} from "./publication/user-document-columns";
import { compileParsedUserDocumentFilter } from "./query/user-document.filter";
import { parseUserDocumentFilter } from "./user-document-filter";

export { evaluateUserDocumentAdmission } from "./admission-evaluator";

export function createApplicationAdmissionEvaluator(db: DbClient) {
  return {
    async evaluate({
      clientCode,
      subjectIdentifier,
      filter,
    }: ApplicationAdmissionInput): Promise<ApplicationAdmissionResult> {
      try {
        const matches = compileParsedUserDocumentFilter(
          parseUserDocumentFilter(filter),
          ClientCodeSchema.parse(clientCode),
          { includeCandidates: false },
        );
        const [row] = await db
          .select({
            publication: authoritativeUserDocumentColumns,
            matches: sql<boolean>`${matches}`,
          })
          .from(userDocuments)
          .where(
            and(
              eq(userDocuments.subjectIdentifier, subjectIdentifier),
              eq(userDocuments.schemaVersion, USER_DOCUMENT_SCHEMA_VERSION),
              sql`${userDocuments.searchVisible}`,
            ),
          )
          .limit(1);
        if (!row || typeof row.matches !== "boolean") return "unavailable";

        validateLiveUserDocumentAuthority(row.publication);
        return row.matches ? "match" : "no-match";
      } catch {
        // A malformed document may also fail inside SQL. Driver errors can include rule values.
        return "unavailable";
      }
    },
  };
}
