import { sql } from "drizzle-orm";
import { check, type PgColumn } from "drizzle-orm/pg-core";

export const DocumentWorkStatus = {
  Pending: "pending",
  Processing: "processing",
  Processed: "processed",
  Failed: "failed",
} as const;

export type DocumentWorkStatus = (typeof DocumentWorkStatus)[keyof typeof DocumentWorkStatus];

export type DocumentRebuildRequest = { targetId: number; version: string };

export function documentWorkProcessingCheck(
  name: string,
  cols: { status: PgColumn; processingToken: PgColumn; processingStartedAt: PgColumn },
) {
  return check(
    name,
    sql`(${cols.status} = 'processing') = (${cols.processingToken} IS NOT NULL AND ${cols.processingStartedAt} IS NOT NULL)`,
  );
}
