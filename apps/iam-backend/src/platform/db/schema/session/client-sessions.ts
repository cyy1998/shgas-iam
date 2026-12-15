import { sql } from "drizzle-orm";
import { check, index, integer, snakeCase, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { users } from "../core/users";
import { protocolCheck } from "./columns";
import { userSessions } from "./user-sessions";

const clientSessionOwner = {
  userSessionId: uuid()
    .notNull()
    .references(() => userSessions.id, { onDelete: "cascade" }),
  clientCode: varchar({ length: 64 }).notNull(),
  protocol: varchar({ length: 16 }).$type<"oidc" | "custom_sso">().notNull(),
};

export const clientSessions = snakeCase.table(
  "client_session",
  {
    id: uuid().primaryKey(),
    ...clientSessionOwner,
    userId: integer()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    authorizedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    revokedAt: timestamp({ withTimezone: true }),
  },
  (table) => [
    uniqueIndex("client_session_active_slot_uq")
      .on(table.userSessionId, table.clientCode)
      .where(sql`${table.revokedAt} IS NULL`),
    index("client_session_user_session_id_idx").on(table.userSessionId),
    index("client_session_expires_at_idx").on(table.expiresAt),
    index("client_session_client_active_idx").on(table.clientCode).where(sql`${table.revokedAt} IS NULL`),
    index("client_session_user_active_idx")
      .on(table.userId, table.createdAt.desc())
      .where(sql`${table.revokedAt} IS NULL`),
    index("client_session_user_session_active_idx").on(table.userSessionId).where(sql`${table.revokedAt} IS NULL`),
    protocolCheck("client_session_protocol_check", table.protocol),
    check("client_session_expiry_check", sql`${table.expiresAt} > ${table.createdAt}`),
    check("client_session_revoked_check", sql`${table.revokedAt} IS NULL OR ${table.revokedAt} >= ${table.createdAt}`),
  ],
);

export const clientSessionBinding = {
  ...clientSessionOwner,
  clientSessionId: uuid()
    .notNull()
    .references(() => clientSessions.id, { onDelete: "cascade" }),
};
