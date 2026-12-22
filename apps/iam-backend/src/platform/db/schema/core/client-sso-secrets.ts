import { sql } from "drizzle-orm";
import { check, snakeCase, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { digest, digestLengthCheck } from "../_shared/columns";
import { clients } from "./clients";

export const clientSsoSecrets = snakeCase.table(
  "client_sso_secret",
  {
    credentialId: uuid().primaryKey(),
    clientCode: varchar({ length: 64 })
      .notNull()
      .references(() => clients.clientCode, { onDelete: "cascade" }),
    slot: varchar({ length: 16, enum: ["current", "previous"] }).notNull(),
    digest: digest("digest").notNull(),
    pepperVersion: varchar({ length: 32 }).notNull(),
    createdAt: timestamp({ withTimezone: true, mode: "string" }).notNull(),
    expiresAt: timestamp({ withTimezone: true, mode: "string" }),
    revokedAt: timestamp({ withTimezone: true, mode: "string" }),
    lastUsedAt: timestamp({ withTimezone: true, mode: "string" }),
  },
  (table) => [
    check("client_sso_secret_slot_check", sql`${table.slot} IN ('current', 'previous')`),
    digestLengthCheck("client_sso_secret_digest_length_check", table.digest),
    check("client_sso_secret_pepper_version_check", sql`length(${table.pepperVersion}) > 0`),
    check(
      "client_sso_secret_slot_expiry_check",
      sql`(${table.slot} = 'current' AND ${table.expiresAt} IS NULL)
      OR (${table.slot} = 'previous' AND ${table.expiresAt} IS NOT NULL AND ${table.expiresAt} > ${table.createdAt})`,
    ),
    uniqueIndex("client_sso_secret_active_slot_uq")
      .on(table.clientCode, table.slot)
      .where(sql`${table.revokedAt} IS NULL`),
  ],
);
