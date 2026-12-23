import type { Database } from "@backend/platform/db";
import { sql } from "drizzle-orm";
import { createDocumentBatchRebuilder, type DocumentBuildResult } from "../../update";
import type { PublishedUserDocument } from "../document";
import { userDocumentPublicationValues } from "../publication/user-document-columns";
import { MAX_USER_DOCUMENT_REBUILD_BATCH_SIZE } from "../work.types";
import type { UserDocumentProjectionBundle } from "./user-document-projection";

function publicationRow(document: PublishedUserDocument) {
  const values = userDocumentPublicationValues(document);
  return {
    subject_identifier: values.subjectIdentifier,
    schema_version: values.schemaVersion,
    published_at: values.publishedAt,
    search_visible: values.searchVisible,
    username: values.username,
    name: values.name,
    mobile: values.mobile,
    wx_id: values.wxId,
    user_type: values.userType,
    status: values.status,
    custom_attributes: values.customAttributes ?? undefined,
    public_employments: values.publicEmployments ?? undefined,
    employment_roles: values.employmentRoles ?? undefined,
    responsibility_target_org_attrs: values.responsibilityTargetOrgAttrs ?? undefined,
    org_path_codes: values.orgPathCodes,
    role_keys: values.roleKeys,
  };
}

export function createUserDocumentUpdateProcessor<TDocument extends PublishedUserDocument>(input: {
  db: Database;
  projection: UserDocumentProjectionBundle<TDocument>;
  clock: { nowDate(): Date };
  batchSize: number;
  subjectFactsCache: { invalidate(subjectIdentifier: string): Promise<void> };
}) {
  if (!Number.isSafeInteger(input.batchSize) || input.batchSize < 1)
    throw new RangeError("User Document rebuild requires a positive safe batch size");
  const batchSize = Math.min(input.batchSize, MAX_USER_DOCUMENT_REBUILD_BATCH_SIZE);
  type Row = ReturnType<typeof publicationRow>;
  return createDocumentBatchRebuilder<Row>({
    kind: "user",
    db: input.db,
    clock: input.clock,
    batchSize,
    async buildMany(tx, requests, observedAt, signal) {
      const results = await input.projection
        .createBuilder({ db: tx, clock: { nowDate: () => observedAt }, batchSize, signal })
        .buildManyResults(requests.map(({ targetId, version }) => ({ userId: targetId, sourceVersion: version })));
      return results.map((result): DocumentBuildResult<Row> => {
        const identity = { targetId: result.userId, version: result.sourceVersion };
        if (result.status === "failed") return { ...identity, status: "failed", error: result.error };
        try {
          const profile = input.projection.parseDocumentRow(result.document);
          if (profile.userId !== identity.targetId || profile.sourceVersion !== identity.version)
            throw new Error("User Document candidate identity or version mismatch");
          return { ...identity, status: "built", row: publicationRow(profile) };
        } catch (error) {
          return { ...identity, status: "failed", error };
        }
      });
    },
    assignments: sql`
      subject_identifier = p.subject_identifier, published_at = p.published_at, update_time = p.published_at,
      username = p.username, name = p.name, mobile = p.mobile, wx_id = p.wx_id,
      user_type = p.user_type, status = p.status, custom_attributes = p.custom_attributes,
      public_employments = p.public_employments, employment_roles = p.employment_roles,
      responsibility_target_org_attrs = p.responsibility_target_org_attrs,
      org_path_codes = p.org_path_codes, role_keys = p.role_keys`,
    onPublished: (row) => input.subjectFactsCache.invalidate(row.subject_identifier),
  });
}
