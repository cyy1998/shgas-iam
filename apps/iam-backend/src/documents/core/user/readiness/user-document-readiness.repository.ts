import { isDeepStrictEqual } from "node:util";
import type { DbClient } from "@backend/platform/db";
import { userDocuments, users } from "@backend/platform/db/schema/public";
import { asc, eq, gt, sql } from "drizzle-orm";
import { validatedPublicationChecks } from "../../publication-constraints";
import type { PublishedUserDocument } from "../document";
import {
  parsePublishedUserDocumentRow,
  publishedUserDocumentColumns,
  userDocumentPublicationValues,
} from "../publication/user-document-columns";
import type { UserDocumentProjectionBundle } from "../worker/user-document-projection";
import type { UserDocumentReadinessPageRow } from "./user-document-readiness";

export function createUserDocumentReadinessRepository<TDocument extends PublishedUserDocument>(
  db: DbClient,
  options: { projection: UserDocumentProjectionBundle<TDocument>; buildBatchSize: number },
) {
  return {
    async readVerificationSummary(signal?: AbortSignal) {
      signal?.throwIfAborted();
      const [summary] = await db.execute<{
        userCount: number;
        documentCount: number;
        documentSubjectCount: number;
        distinctDocumentSubjectCount: number;
        orphanDocumentCount: number;
        deletedUsers: number;
        tombstones: number;
        placeholders: number;
      }>(sql`SELECT
        COUNT(${users.id})::int AS "userCount",
        COUNT(*) FILTER (WHERE ${users.isDelete})::int AS "deletedUsers",
        COUNT(${userDocuments.userId})::int AS "documentCount",
        COUNT(${userDocuments.sourceVersion}) FILTER (WHERE NOT ${userDocuments.searchVisible})::int AS "tombstones",
        COUNT(${userDocuments.userId}) FILTER (WHERE ${userDocuments.sourceVersion} IS NULL)::int AS "placeholders",
        COUNT(${userDocuments.subjectIdentifier})::int AS "documentSubjectCount",
        COUNT(DISTINCT ${userDocuments.subjectIdentifier})::int AS "distinctDocumentSubjectCount",
        COUNT(*) FILTER (WHERE ${users.id} IS NULL)::int AS "orphanDocumentCount"
        FROM ${users} FULL JOIN ${userDocuments} ON ${users.id} = ${userDocuments.userId}`);
      if (!summary) throw new Error("User Document readiness summary is incomplete");
      signal?.throwIfAborted();
      const validated = await validatedPublicationChecks(db, "user_document");
      const missingConstraints = [
        "user_document_requested_version_check",
        "user_document_dirty_at_check",
        "user_document_publication_check",
        "user_document_source_version_positive_check",
        "user_document_v2_visibility_check",
        "user_document_custom_attributes_check",
        "user_document_responsibility_target_org_attrs_check",
      ].filter((name) => !validated.has(name));
      return { ...summary, missingConstraints };
    },
    async scanPage(input: {
      afterUserId: number;
      limit: number;
      signal?: AbortSignal;
    }): Promise<Array<UserDocumentReadinessPageRow<TDocument>>> {
      input.signal?.throwIfAborted();
      const rows = await db
        .select({
          userId: users.id,
          userSubjectIdentifier: users.subjectIdentifier,
          userStatus: users.status,
          userDeleted: users.isDelete,
          publication: publishedUserDocumentColumns,
          requestedVersion: userDocuments.requestedVersion,
        })
        .from(users)
        .leftJoin(userDocuments, eq(userDocuments.userId, users.id))
        .where(gt(users.id, input.afterUserId))
        .orderBy(asc(users.id))
        .limit(input.limit);
      input.signal?.throwIfAborted();
      return rows.map((row) => {
        const base = {
          userId: row.userId,
          subjectIdentifier: row.userSubjectIdentifier,
        };
        const issue = (code: string): UserDocumentReadinessPageRow<TDocument> => ({
          ...base,
          currentDocument: null,
          documentIssue: code,
        });
        const publication = row.publication;
        if (publication === null) return issue("document-missing");
        if (publication.sourceVersion === null || publication.sourceVersion !== row.requestedVersion)
          return issue("unpublished-version");
        if (publication.schemaVersion !== options.projection.schemaVersion) return issue("document-version-mismatch");
        if (publication.subjectIdentifier !== row.userSubjectIdentifier) return issue("document-identity-mismatch");
        let currentDocument: TDocument;
        try {
          currentDocument = options.projection.parseDocumentRow(parsePublishedUserDocumentRow(publication));
        } catch {
          return issue("document-invalid");
        }
        if (
          row.userDeleted !== (currentDocument.document === null) ||
          (currentDocument.document !== null && currentDocument.document.status !== row.userStatus)
        )
          return issue("document-identity-mismatch");
        return {
          ...base,
          currentDocument,
          documentIssue: null,
          publicationMatches(expected) {
            const { publishedAt: _actualTime, jsonNullsAbsent: _jsonNullsAbsent, ...actual } = publication;
            const { publishedAt: _expectedTime, ...values } = userDocumentPublicationValues(expected);
            // Compare raw physical columns to source-derived values using JSON's value model.
            return isDeepStrictEqual(actual, JSON.parse(JSON.stringify(values)));
          },
        };
      });
    },
    async rebuildExpected(profiles: TDocument[], observedAt: Date, signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (!profiles.length) return [];
      return await options.projection
        .createBuilder({ db, clock: { nowDate: () => observedAt }, batchSize: options.buildBatchSize, signal })
        .buildManyResults(
          profiles.map((profile) => ({ userId: profile.userId, sourceVersion: profile.sourceVersion })),
        );
    },
  };
}
