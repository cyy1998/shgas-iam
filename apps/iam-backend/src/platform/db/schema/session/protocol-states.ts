import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  jsonb,
  primaryKey,
  snakeCase,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { clientSessionBinding } from "./client-sessions";
import { digest, digestLengthCheck, protocolCheck } from "./columns";
import { refreshTokenFamilies } from "./refresh-tokens";

export const authorizationCodes = snakeCase.table(
  "authorization_code",
  {
    codeDigest: digest().primaryKey(),
    ...clientSessionBinding,
    issuer: text(),
    payload: jsonb().$type<Record<string, unknown>>().notNull(),
    issuedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    consumedAt: timestamp({ withTimezone: true }),
    issuedTokenDigest: digest(),
    issuedRefreshFamilyId: uuid(),
  },
  (table) => [
    foreignKey({
      name: "authorization_code_issued_refresh_family_id_fkey",
      columns: [table.issuedRefreshFamilyId],
      foreignColumns: [refreshTokenFamilies.id],
    }).onDelete("set null"),
    index("authorization_code_user_session_id_idx").on(table.userSessionId),
    index("authorization_code_client_session_id_idx").on(table.clientSessionId),
    index("authorization_code_issued_refresh_family_id_idx").on(table.issuedRefreshFamilyId),
    index("authorization_code_expires_at_idx").on(table.expiresAt),
    digestLengthCheck("authorization_code_digest_length_check", table.codeDigest),
    protocolCheck("authorization_code_protocol_check", table.protocol),
    check("authorization_code_payload_object_check", sql`jsonb_typeof(${table.payload}) = 'object'`),
    check("authorization_code_expiry_check", sql`${table.expiresAt} > ${table.issuedAt}`),
    digestLengthCheck("authorization_code_issued_digest_length_check", table.issuedTokenDigest),
    check(
      "authorization_code_consumed_check",
      sql`${table.consumedAt} IS NOT NULL OR (${table.issuedTokenDigest} IS NULL AND ${table.issuedRefreshFamilyId} IS NULL)`,
    ),
  ],
);

export const protocolTransientStates = snakeCase.table(
  "protocol_transient_state",
  {
    kind: varchar({ length: 24 })
      .$type<"custom_sso_cont" | "oidc_cont" | "oidc_logout" | "sso_trusted_resume">()
      .notNull(),
    handleDigest: digest().notNull(),
    browserDigest: digest().notNull(),
    csrfDigest: digest(),
    completionDigest: text(),
    payload: jsonb().$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.kind, table.handleDigest] }),
    index("protocol_transient_state_expires_at_idx").on(table.expiresAt),
    check(
      "protocol_transient_state_kind_check",
      sql`${table.kind} IN ('custom_sso_cont', 'oidc_cont', 'oidc_logout', 'sso_trusted_resume')`,
    ),
    digestLengthCheck("protocol_transient_state_handle_digest_length_check", table.handleDigest),
    digestLengthCheck("protocol_transient_state_browser_digest_length_check", table.browserDigest),
    digestLengthCheck("protocol_transient_state_csrf_digest_length_check", table.csrfDigest),
    check("protocol_transient_state_payload_object_check", sql`jsonb_typeof(${table.payload}) = 'object'`),
    check("protocol_transient_state_expiry_check", sql`${table.expiresAt} > ${table.createdAt}`),
  ],
);
