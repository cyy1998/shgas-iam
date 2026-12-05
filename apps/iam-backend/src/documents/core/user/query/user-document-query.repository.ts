import { PublishedUserLoginProfileSchema } from "@backend/directory/domain/user";
import type { DbClient } from "@backend/platform/db";
import { userDocuments } from "@backend/platform/db/schema/public";
import { and, eq } from "drizzle-orm";
import { currentVisibleUserDocument } from "./current-document";

const MobileSchema = PublishedUserLoginProfileSchema.pick({ mobile: true });

export function createUserDocumentQueryRepository(db: DbClient) {
  return {
    async getCurrentLoginProfileByUserId(userId: number) {
      const [row] = await db
        .select({ username: userDocuments.username, name: userDocuments.name, mobile: userDocuments.mobile })
        .from(userDocuments)
        .where(and(currentVisibleUserDocument, eq(userDocuments.userId, userId)))
        .limit(1);
      return row ? PublishedUserLoginProfileSchema.parse(row) : null;
    },
    async getCurrentMobileByUsername(username: string) {
      const rows = await db
        .select({ mobile: userDocuments.mobile })
        .from(userDocuments)
        .where(and(currentVisibleUserDocument, eq(userDocuments.username, username)))
        .limit(2);
      if (rows.length > 1) throw new Error("Published directory contains duplicate usernames");
      return rows[0] ? MobileSchema.parse(rows[0]) : null;
    },
  };
}
export type UserDocumentQueryRepository = ReturnType<typeof createUserDocumentQueryRepository>;
