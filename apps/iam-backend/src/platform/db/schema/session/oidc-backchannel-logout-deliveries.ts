import { sql } from "drizzle-orm";
import { check, index, integer, snakeCase, text, timestamp, uuid, varchar } from "drizzle-orm/pg-core";

// A delivery must survive cleanup of its originating session and client.
export const oidcBackchannelLogoutDeliveries = snakeCase.table(
  "oidc_backchannel_logout_delivery",
  {
    id: uuid().primaryKey(),
    clientCode: varchar({ length: 64 }).notNull(),
    issuer: text().notNull(),
    subjectIdentifier: text().notNull(),
    sid: text(),
    backchannelLogoutUri: text().notNull(),
    triggerReason: varchar({ length: 64 }).notNull(),
    status: varchar({ length: 16, enum: ["pending", "processing", "delivered", "failed"] }).notNull(),
    attempts: integer().notNull().default(0),
    maxAttempts: integer().notNull().default(6),
    nextAttemptAt: timestamp({ withTimezone: true, mode: "string" }).notNull(),
    processingToken: uuid(),
    processingStartedAt: timestamp({ withTimezone: true, mode: "string" }),
    lastHttpStatus: integer(),
    lastError: text(),
    createdAt: timestamp({ withTimezone: true, mode: "string" }).notNull(),
    deliveredAt: timestamp({ withTimezone: true, mode: "string" }),
  },
  (table) => [
    check("oidc_bcl_delivery_status_check", sql`${table.status} IN ('pending', 'processing', 'delivered', 'failed')`),
    check(
      "oidc_bcl_delivery_processing_check",
      sql`
      (${table.status} = 'processing' AND ${table.processingToken} IS NOT NULL AND ${table.processingStartedAt} IS NOT NULL)
      OR (${table.status} <> 'processing' AND ${table.processingToken} IS NULL AND ${table.processingStartedAt} IS NULL)`,
    ),
    check(
      "oidc_bcl_delivery_delivered_check",
      sql`
      (${table.status} = 'delivered' AND ${table.deliveredAt} IS NOT NULL)
      OR (${table.status} <> 'delivered' AND ${table.deliveredAt} IS NULL)`,
    ),
    check("oidc_bcl_delivery_attempts_check", sql`${table.attempts} >= 0 AND ${table.maxAttempts} >= 1`),
    check(
      "oidc_bcl_delivery_non_empty_check",
      sql`
      length(${table.issuer}) > 0 AND length(${table.subjectIdentifier}) > 0 AND length(${table.backchannelLogoutUri}) > 0`,
    ),
    index("oidc_bcl_delivery_due_idx").on(table.nextAttemptAt).where(sql`${table.status} = 'pending'`),
    index("oidc_bcl_delivery_processing_idx").on(table.processingStartedAt).where(sql`${table.status} = 'processing'`),
    index("oidc_bcl_delivery_cleanup_idx").on(table.createdAt).where(sql`${table.status} IN ('delivered', 'failed')`),
  ],
);
