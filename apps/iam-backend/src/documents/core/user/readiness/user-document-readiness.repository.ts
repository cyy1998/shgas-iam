import { isDeepStrictEqual } from "node:util";
import type { DbClient } from "@backend/platform/db";
import {
  UserDocumentWorkStatus,
  userDocumentRebuildStates,
  userDocuments,
  users,
} from "@backend/platform/db/schema/public";
import { UserStatus } from "@iam/contracts-core";
import { asc, eq, gt, sql } from "drizzle-orm";
import type { PublishedUserDocument } from "../document";
import {
  parsePublishedUserDocumentRow,
  publishedUserDocumentColumns,
  userDocumentPublicationValues,
} from "../publication/user-document-columns";
import type { UserDocumentProjectionBundle } from "../worker/user-document-projection";
import type { UserDocumentReadinessPageRow } from "./user-document-readiness";
import { verifyUserDocumentWork } from "./user-document-work-verification";
export function createUserDocumentReadinessRepository<
  TDocument extends PublishedUserDocument,
  TFactsRecord extends { subjectIdentifier: string; sourceVersion: string },
>(
  db: DbClient,
  options: { projection: UserDocumentProjectionBundle<TDocument, TFactsRecord>; buildBatchSize: number },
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
      }>(sql`SELECT
        (SELECT COUNT(*)::int FROM ${users}) AS "userCount",
        (SELECT COUNT(*)::int FROM ${userDocuments}) AS "documentCount",
        (SELECT COUNT(${userDocuments.subjectIdentifier})::int FROM ${userDocuments}) AS "documentSubjectCount",
        (SELECT COUNT(DISTINCT ${userDocuments.subjectIdentifier})::int FROM ${userDocuments}) AS "distinctDocumentSubjectCount",
        (SELECT COUNT(*)::int FROM ${userDocuments} LEFT JOIN ${users} ON ${users.id}=${userDocuments.userId} WHERE ${users.id} IS NULL) AS "orphanDocumentCount"`);
      if (!summary) throw new Error("User Document readiness summary is incomplete");
      signal?.throwIfAborted();
      return { ...summary, ...(await verifyUserDocumentWork(db, signal)) };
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
          requiredVersion: userDocumentRebuildStates.version,
          rebuildStatus: userDocumentRebuildStates.status,
          postVersion: userDocumentRebuildStates.postPublicationVersion,
          postStatus: userDocumentRebuildStates.postPublicationStatus,
        })
        .from(users)
        .leftJoin(userDocuments, eq(userDocuments.userId, users.id))
        .leftJoin(userDocumentRebuildStates, eq(userDocumentRebuildStates.userId, users.id))
        .where(gt(users.id, input.afterUserId))
        .orderBy(asc(users.id))
        .limit(input.limit);
      input.signal?.throwIfAborted();
      return rows.map((row) => {
        const base = {
          userId: row.userId,
          subjectIdentifier: row.userSubjectIdentifier,
          accountAvailable: row.userStatus === UserStatus.Enable && !row.userDeleted,
        };
        const issue = (code: string): UserDocumentReadinessPageRow<TDocument> => ({
          ...base,
          currentDocument: null,
          documentIssue: code,
        });
        const publication = row.publication;
        if (publication === null) return issue("document-missing");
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
        if (
          row.rebuildStatus !== UserDocumentWorkStatus.Processed ||
          row.requiredVersion !== currentDocument.sourceVersion
        )
          return issue("document-not-current");
        if (row.postVersion !== currentDocument.sourceVersion || row.postStatus !== "processed")
          return issue("document-post-publication-incomplete");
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
