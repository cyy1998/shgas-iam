import type { DbClient } from "@backend/platform/db";
import { userDocuments } from "@backend/platform/db/schema/public";
import { sql } from "drizzle-orm";
import type { PublishedUserDocument } from "../document";
import { type UserDocumentPublicationValues, userDocumentPublicationValues } from "./user-document-columns";

export function createUserDocumentRowRepository(db: DbClient) {
  async function upsertPreparedValues(inputs: readonly UserDocumentPublicationValues[]) {
    if (inputs.length > 1_000) throw new RangeError("User Document publication batch exceeds its target limit");
    const values = [...inputs].sort((left, right) => left.userId - right.userId);
    if (!values.length) return [];
    if (new Set(values.map(({ userId }) => userId)).size !== values.length)
      throw new TypeError("User Document publication contains duplicate targets");

    const rows = await db
      .insert(userDocuments)
      .values(values.map((value) => ({ ...value, requestedVersion: value.sourceVersion })))
      .onConflictDoUpdate({
        target: userDocuments.userId,
        set: {
          requestedVersion: sql`excluded.requested_version`,
          dirtyAt: null,
          subjectIdentifier: sql`excluded.subject_identifier`,
          schemaVersion: sql`excluded.schema_version`,
          sourceVersion: sql`excluded.source_version`,
          publishedAt: sql`excluded.published_at`,
          searchVisible: sql`excluded.search_visible`,
          username: sql`excluded.username`,
          name: sql`excluded.name`,
          mobile: sql`excluded.mobile`,
          wxId: sql`excluded.wx_id`,
          userType: sql`excluded.user_type`,
          status: sql`excluded.status`,
          customAttributes: sql`excluded.custom_attributes`,
          publicEmployments: sql`excluded.public_employments`,
          employmentRoles: sql`excluded.employment_roles`,
          responsibilityTargetOrgAttrs: sql`excluded.responsibility_target_org_attrs`,
          orgPathCodes: sql`excluded.org_path_codes`,
          roleKeys: sql`excluded.role_keys`,
          updateTime: sql`excluded.published_at`,
        },
        setWhere: sql`${userDocuments.requestedVersion} <= excluded.source_version`,
      })
      .returning({ userId: userDocuments.userId });
    return rows.map(({ userId }) => userId);
  }

  async function upsertMany(inputs: readonly PublishedUserDocument[]) {
    if (inputs.length > 1_000) throw new RangeError("User Document publication batch exceeds its target limit");
    return await upsertPreparedValues(inputs.map(userDocumentPublicationValues));
  }

  return {
    upsertMany,
    upsertPreparedValues,
    async upsert(input: PublishedUserDocument) {
      return (await upsertMany([input])).length > 0;
    },
  };
}
