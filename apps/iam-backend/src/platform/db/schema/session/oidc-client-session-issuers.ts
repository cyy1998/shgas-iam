import { sql } from "drizzle-orm";
import { check, primaryKey, snakeCase, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { clientSessions } from "./client-sessions";

export const oidcClientSessionIssuers = snakeCase.table(
  "oidc_client_session_issuer",
  {
    clientSessionId: uuid()
      .notNull()
      .references(() => clientSessions.id, { onDelete: "cascade" }),
    issuer: text().notNull(),
    createdAt: timestamp({ withTimezone: true, mode: "string" }).notNull(),
    lastIssuedAt: timestamp({ withTimezone: true, mode: "string" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.clientSessionId, table.issuer] }),
    check("oidc_client_session_issuer_non_empty_check", sql`length(${table.issuer}) > 0`),
  ],
);
