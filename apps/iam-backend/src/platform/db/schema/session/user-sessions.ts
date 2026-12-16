import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  integer,
  snakeCase,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { users } from "../core/users";
import { digest, digestLengthCheck } from "./columns";

export const userSessions = snakeCase.table(
  "user_session",
  {
    id: uuid().primaryKey(),
    tokenDigest: digest().notNull(),
    sidSeed: digest(),
    userId: integer()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessVersion: bigint({ mode: "number" }).notNull(),
    authTime: timestamp({ withTimezone: true }).notNull(),
    amr: text().array().notNull(),
    originIp: varchar({ length: 64 }),
    originUserAgent: varchar({ length: 512 }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    revokedAt: timestamp({ withTimezone: true }),
    revokedReason: varchar({ length: 32 }),
  },
  (table) => [
    uniqueIndex("user_session_token_digest_uq").on(table.tokenDigest),
    index("user_session_active_expires_idx").on(table.expiresAt.desc()).where(sql`${table.revokedAt} IS NULL`),
    index("user_session_user_active_expires_idx")
      .on(table.userId, table.expiresAt.desc())
      .where(sql`${table.revokedAt} IS NULL`),
    index("user_session_expires_at_idx").on(table.expiresAt),
    digestLengthCheck("user_session_token_digest_length_check", table.tokenDigest),
    digestLengthCheck("user_session_sid_seed_length_check", table.sidSeed),
    check("user_session_access_version_positive_check", sql`${table.accessVersion} > 0`),
    check("user_session_expiry_check", sql`${table.expiresAt} > ${table.createdAt}`),
    check("user_session_revoked_check", sql`${table.revokedAt} IS NULL OR ${table.revokedAt} >= ${table.createdAt}`),
  ],
);
