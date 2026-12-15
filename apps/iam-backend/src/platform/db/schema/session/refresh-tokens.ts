import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  snakeCase,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { clientSessionBinding } from "./client-sessions";
import { digest, digestLengthCheck, protocolCheck } from "./columns";

export const refreshTokenFamilies = snakeCase.table(
  "refresh_token_family",
  {
    id: uuid().primaryKey(),
    ...clientSessionBinding,
    status: varchar({ length: 16 }).$type<"active" | "revoked">().notNull().default("active"),
    currentGeneration: integer().notNull().default(1),
    currentTokenDigest: digest().notNull(),
    previousTokenDigest: digest(),
    graceUntil: timestamp({ withTimezone: true }),
    graceFingerprint: text(),
    graceSealedPayload: text(),
    metadata: jsonb().$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    replayRetentionExpiresAt: timestamp({ withTimezone: true }).notNull(),
    revokedAt: timestamp({ withTimezone: true }),
  },
  (table) => [
    index("refresh_token_family_user_session_id_idx").on(table.userSessionId),
    index("refresh_token_family_retention_expires_idx").on(table.replayRetentionExpiresAt),
    index("refresh_token_family_client_session_id_idx").on(table.clientSessionId),
    protocolCheck("refresh_token_family_protocol_check", table.protocol),
    check("refresh_token_family_status_check", sql`${table.status} IN ('active', 'revoked')`),
    check("refresh_token_family_generation_check", sql`${table.currentGeneration} >= 1`),
    digestLengthCheck("refresh_token_family_current_digest_length_check", table.currentTokenDigest),
    digestLengthCheck("refresh_token_family_previous_digest_length_check", table.previousTokenDigest),
    check("refresh_token_family_metadata_object_check", sql`jsonb_typeof(${table.metadata}) = 'object'`),
    check("refresh_token_family_expiry_check", sql`${table.expiresAt} > ${table.createdAt}`),
    check("refresh_token_family_retention_check", sql`${table.replayRetentionExpiresAt} >= ${table.expiresAt}`),
    check(
      "refresh_token_family_revoked_check",
      sql`(${table.status} = 'active' AND ${table.revokedAt} IS NULL)
        OR (${table.status} = 'revoked' AND ${table.revokedAt} IS NOT NULL)`,
    ),
    check(
      "refresh_token_family_previous_generation_check",
      sql`(${table.currentGeneration} = 1 AND ${table.previousTokenDigest} IS NULL)
        OR (${table.currentGeneration} > 1 AND ${table.previousTokenDigest} IS NOT NULL)`,
    ),
    check(
      "refresh_token_family_grace_check",
      sql`(${table.graceUntil} IS NULL) = (${table.graceFingerprint} IS NULL)
        AND (${table.graceUntil} IS NULL) = (${table.graceSealedPayload} IS NULL)`,
    ),
  ],
);

export const refreshTokens = snakeCase.table(
  "refresh_token",
  {
    tokenDigest: digest().primaryKey(),
    familyId: uuid()
      .notNull()
      .references(() => refreshTokenFamilies.id, { onDelete: "cascade" }),
    generation: integer().notNull(),
    clientCode: varchar({ length: 64 }).notNull(),
    status: varchar({ length: 16 }).$type<"active" | "used">().notNull().default("active"),
    issuedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    usedAt: timestamp({ withTimezone: true }),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("refresh_token_family_generation_uq").on(table.familyId, table.generation),
    index("refresh_token_expires_at_idx").on(table.expiresAt),
    digestLengthCheck("refresh_token_digest_length_check", table.tokenDigest),
    check("refresh_token_generation_check", sql`${table.generation} >= 1`),
    check("refresh_token_status_check", sql`${table.status} IN ('active', 'used')`),
    check("refresh_token_expiry_check", sql`${table.expiresAt} > ${table.issuedAt}`),
    check(
      "refresh_token_used_check",
      sql`(${table.status} = 'active' AND ${table.usedAt} IS NULL)
        OR (${table.status} = 'used' AND ${table.usedAt} IS NOT NULL)`,
    ),
  ],
);
