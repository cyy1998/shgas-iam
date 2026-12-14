import { sql } from "drizzle-orm";
import { bigserial, check, index, integer, snakeCase, timestamp, varchar } from "drizzle-orm/pg-core";
import { users } from "../core/users";

export const loginFailureEvents = snakeCase.table(
  "login_failure_event",
  {
    id: bigserial({ mode: "bigint" }).primaryKey(),
    userId: integer()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    occurredAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [
    index("login_failure_event_user_occurred_at_idx").on(table.userId, table.occurredAt.desc()),
    index("login_failure_event_expires_at_idx").on(table.expiresAt),
    check("login_failure_event_expiry_check", sql`${table.expiresAt} > ${table.occurredAt}`),
  ],
);

export const loginRestrictions = snakeCase.table(
  "login_restriction",
  {
    userId: integer()
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    triggerMethod: varchar({ length: 32 }).notNull(),
    restrictedUntil: timestamp({ withTimezone: true }).notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("login_restriction_restricted_until_idx").on(table.restrictedUntil.desc())],
);
