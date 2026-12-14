import { sql } from "drizzle-orm";
import { check, index, snakeCase, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { clientSessionBinding } from "./client-sessions";
import { digest, digestLengthCheck, protocolCheck } from "./columns";
import { refreshTokenFamilies } from "./refresh-tokens";

export const accessTokens = snakeCase.table(
  "access_token",
  {
    tokenDigest: digest().primaryKey(),
    tokenId: uuid().notNull(),
    ...clientSessionBinding,
    refreshFamilyId: uuid().references(() => refreshTokenFamilies.id, { onDelete: "cascade" }),
    issuer: text(),
    scope: text(),
    issuedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    revokedAt: timestamp({ withTimezone: true }),
  },
  (table) => [
    uniqueIndex("access_token_id_uq").on(table.tokenId),
    index("access_token_user_session_id_idx").on(table.userSessionId),
    index("access_token_expires_at_idx").on(table.expiresAt),
    index("access_token_refresh_family_id_idx")
      .on(table.refreshFamilyId)
      .where(sql`${table.refreshFamilyId} IS NOT NULL`),
    index("access_token_client_session_id_idx").on(table.clientSessionId),
    digestLengthCheck("access_token_digest_length_check", table.tokenDigest),
    protocolCheck("access_token_protocol_check", table.protocol),
    check("access_token_expiry_check", sql`${table.expiresAt} > ${table.issuedAt}`),
    check(
      "access_token_protocol_fields_check",
      sql`(${table.protocol} = 'oidc' AND ${table.issuer} IS NOT NULL AND ${table.scope} IS NOT NULL)
        OR (${table.protocol} = 'custom_sso' AND ${table.issuer} IS NULL)`,
    ),
  ],
);
