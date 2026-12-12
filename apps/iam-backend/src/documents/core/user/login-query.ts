import { PublishedUserLoginProfileSchema, UserNotFoundError } from "@backend/directory/domain/user";
import type { DbClient } from "@backend/platform/db";
import { userDocuments } from "@backend/platform/db/schema/public";
import { and, eq } from "drizzle-orm";
import { currentVisibleUserDocument } from "./query/current-document";

const MobileSchema = PublishedUserLoginProfileSchema.pick({ mobile: true });

export function createUserLoginQuery(db: DbClient) {
  return {
    async getLoginProfileByUserId(userId: number) {
      const [row] = await db
        .select({ username: userDocuments.username, name: userDocuments.name, mobile: userDocuments.mobile })
        .from(userDocuments)
        .where(and(currentVisibleUserDocument, eq(userDocuments.userId, userId)))
        .limit(1);
      if (row === undefined) throw new UserNotFoundError("用户画像不存在");
      return PublishedUserLoginProfileSchema.parse(row);
    },
    async getMobileByUsername(username: string) {
      const rows = await db
        .select({ mobile: userDocuments.mobile })
        .from(userDocuments)
        .where(and(currentVisibleUserDocument, eq(userDocuments.username, username)))
        .limit(2);
      if (rows.length > 1) throw new Error("Published directory contains duplicate usernames");
      if (rows[0] === undefined) throw new UserNotFoundError("用户画像不存在");
      return MobileSchema.parse(rows[0]).mobile;
    },
  };
}

export type UserLoginQuery = ReturnType<typeof createUserLoginQuery>;
