import type { DbClient } from "@backend/platform/db";
import {
  UserDocumentWorkStatus,
  userDocumentOutboxEntries,
  userDocumentRebuildStates,
  userDocuments,
  users,
} from "@backend/platform/db/schema/public";
import { UserStatus } from "@iam/contracts-core";
import { eq, sql } from "drizzle-orm";
import { createDocumentFactsCacheRecord } from "../document";
import { parsePublishedUserDocumentRow, publishedUserDocumentColumns } from "../publication/user-document-columns";
import type { SubjectFactsPublisherPort } from "../worker/user-document-rebuild.processor";
export interface CreateSubjectAccessAuthorityRepositoryOptions {
  readonly db: DbClient;
  readonly subjectFactsPublisher: SubjectFactsPublisherPort;
}
export function createSubjectAccessAuthorityRepository(options: CreateSubjectAccessAuthorityRepositoryOptions) {
  return {
    async resolve(subjectIdentifier: string) {
      const [row] = await options.db
        .select({
          accountStatus: users.status,
          accountDeleted: users.isDelete,
          publication: publishedUserDocumentColumns,
          requiredVersion: userDocumentRebuildStates.version,
          rebuildStatus: userDocumentRebuildStates.status,
          sourcePending: sql<boolean>`EXISTS (SELECT 1 FROM ${userDocumentOutboxEntries} WHERE ${userDocumentOutboxEntries.status} <> 'processed' AND ${userDocumentOutboxEntries.source} @> jsonb_build_object('change', jsonb_build_object('userId', ${users.id})))`,
        })
        .from(users)
        .leftJoin(userDocuments, eq(userDocuments.userId, users.id))
        .leftJoin(userDocumentRebuildStates, eq(userDocumentRebuildStates.userId, users.id))
        .where(eq(users.subjectIdentifier, subjectIdentifier))
        .limit(1);
      if (!row || row.accountStatus !== UserStatus.Enable || row.accountDeleted)
        return { accountState: "disabled" as const, factsState: "not_current" as const };
      const notCurrent = { accountState: "enabled" as const, factsState: "not_current" as const };
      if (
        row.sourcePending ||
        row.rebuildStatus !== UserDocumentWorkStatus.Processed ||
        row.requiredVersion === null ||
        row.publication?.sourceVersion !== row.requiredVersion
      )
        return notCurrent;
      let record: ReturnType<typeof createDocumentFactsCacheRecord>;
      try {
        const publication = parsePublishedUserDocumentRow(row.publication);
        if (
          publication.document === null ||
          publication.subjectIdentifier !== subjectIdentifier ||
          publication.document.status !== row.accountStatus
        )
          return notCurrent;
        record = createDocumentFactsCacheRecord(publication);
      } catch {
        return notCurrent;
      }
      const result = await options.subjectFactsPublisher.publish(record);
      return result.status === "published"
        ? { accountState: "enabled" as const, factsState: "current" as const }
        : notCurrent;
    },
  };
}
export type SubjectAccessAuthorityRepository = ReturnType<typeof createSubjectAccessAuthorityRepository>;
