import type { DbClient } from "@backend/platform/db";
import { users } from "@backend/platform/db/schema/public";
import { asc, gt } from "drizzle-orm";

export function createUserDocumentMaintenanceRepository(db: DbClient) {
  return {
    async scanUserIds(input: { afterUserId?: number; limit: number }) {
      const rows = await db
        .select({ userId: users.id })
        .from(users)
        .where(input.afterUserId === undefined ? undefined : gt(users.id, input.afterUserId))
        .orderBy(asc(users.id))
        .limit(input.limit);
      return rows.map((row) => row.userId);
    },
  };
}

export type UserDocumentMaintenanceRepository = ReturnType<typeof createUserDocumentMaintenanceRepository>;
