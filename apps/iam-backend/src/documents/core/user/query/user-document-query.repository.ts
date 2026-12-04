import { PublishedUserLoginProfileSchema } from "@backend/directory/domain/user";
import type { DbClient } from "@backend/platform/db";
import { userDocuments } from "@backend/platform/db/schema/public";
import { and, eq, sql } from "drizzle-orm";
import { USER_DOCUMENT_SCHEMA_VERSION } from "../document";

const readable = sql`${userDocuments.searchVisible} AND ${userDocuments.schemaVersion} = ${USER_DOCUMENT_SCHEMA_VERSION}`;
const MobileSchema = PublishedUserLoginProfileSchema.pick({ mobile: true });

export function createUserDocumentQueryRepository(db: DbClient) {
  return {
    async getCurrentLoginProfileByUserId(userId: number) {
      const [row] = await db
        .select({ username: userDocuments.username, name: userDocuments.name, mobile: userDocuments.mobile })
        .from(userDocuments)
        .where(and(readable, eq(userDocuments.userId, userId)))
        .limit(1);
      return row ? PublishedUserLoginProfileSchema.parse(row) : null;
    },
    async getCurrentMobileByUsername(username: string) {
      const rows = await db
        .select({ mobile: userDocuments.mobile })
        .from(userDocuments)
        .where(and(readable, eq(userDocuments.username, username)))
        .limit(2);
      if (rows.length > 1) throw new Error("Published directory contains duplicate usernames");
      return rows[0] ? MobileSchema.parse(rows[0]) : null;
    },
  };
}
export type UserDocumentQueryRepository = ReturnType<typeof createUserDocumentQueryRepository>;
