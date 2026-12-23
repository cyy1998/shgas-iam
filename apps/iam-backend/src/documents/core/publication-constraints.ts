import type { DbClient } from "@backend/platform/db";
import { sql } from "drizzle-orm";

export async function validatedPublicationChecks(db: DbClient, table: "user_document" | "organization_document") {
  // PostgreSQL 16 always enforces CHECKs and has no conenforced column. PostgreSQL 18 can disable them.
  const checks = await db.execute<{ name: string }>(sql`
    SELECT conname AS name FROM pg_constraint c
    WHERE conrelid = to_regclass(${table}) AND contype = 'c' AND convalidated
      AND coalesce((to_jsonb(c)->>'conenforced')::boolean, true)
  `);
  return new Set(checks.map(({ name }) => name));
}
