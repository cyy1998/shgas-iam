import { ClientCodeSchema, ClientSsoConfigSchema, ClientStatus } from "@iam/contracts-core";
import { type Json, sql } from "drizzle-orm";
import { boolean, check, integer, jsonb, snakeCase, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { createInsertSchema, createSelectSchema, createUpdateSchema } from "drizzle-orm/zod";
import { z } from "zod";
import { baseColumns } from "../_shared/base-columns";

const clientStorageExtAttributesSchema = z.record(z.string(), z.unknown());

export const clients = snakeCase.table(
  "client",
  {
    id: baseColumns.id,
    clientCode: varchar({ length: 64 }).notNull().unique(),
    clientName: varchar({ length: 128 }).notNull(),
    clientSecret: varchar({ length: 255 }).notNull(),
    url: varchar({ length: 128 }),
    status: integer().$type<ClientStatus>().notNull().default(ClientStatus.Enable),
    description: varchar({ length: 500 }),
    isDelete: baseColumns.isDelete,
    createTime: baseColumns.createTime,
    updateTime: baseColumns.updateTime,
    extAttributes: jsonb().$type<Record<string, unknown>>().notNull(),
    admissionEnabled: boolean().notNull().default(false),
    admissionFilter: jsonb().$type<Json>(),
    ssoEnabled: boolean().notNull().default(false),
    ssoConfig: jsonb().$type<z.infer<typeof ClientSsoConfigSchema>>(),
    ssoSecret: varchar({ length: 255 }),
    ssoCredentialId: uuid(),
    ssoSecretUpdatedAt: timestamp({ withTimezone: true, mode: "string" }),
  },
  (table) => [
    check(
      "client_role_namespace_check",
      sql`${table.clientCode} <> 'global' AND NOT starts_with(${table.clientCode}, 'global:')`,
    ),
    check(
      "client_admission_enabled_filter_check",
      sql`NOT ${table.admissionEnabled} OR ${table.admissionFilter} IS NOT NULL`,
    ),
    check(
      "client_admission_filter_object_check",
      sql`${table.admissionFilter} IS NULL OR jsonb_typeof(${table.admissionFilter}) = 'object'`,
    ),
    check("client_sso_enabled_config_check", sql`NOT ${table.ssoEnabled} OR ${table.ssoConfig} IS NOT NULL`),
    check(
      "client_sso_credential_check",
      sql`(
    (${table.ssoSecret} IS NULL AND ${table.ssoCredentialId} IS NULL AND ${table.ssoSecretUpdatedAt} IS NULL)
    OR (${table.ssoSecret} IS NOT NULL AND length(${table.ssoSecret}) > 0
      AND ${table.ssoCredentialId} IS NOT NULL AND ${table.ssoSecretUpdatedAt} IS NOT NULL)
  )`,
    ),
    check(
      "client_sso_config_check",
      sql`(${table.ssoConfig} IS NULL OR (
    jsonb_typeof(${table.ssoConfig}) = 'object' AND (
      (${table.ssoConfig}->>'protocol' = 'oidc'
        AND (${table.ssoConfig} - ARRAY['protocol','clientType','redirectUris','postLogoutRedirectUris','backchannelLogoutUri','backchannelLogoutSessionRequired','allowedScopes','tokenEndpointAuthMethod','tokenEndpointAuthMethods','pkceRequired','refreshToken']) = '{}'::jsonb
        AND ${table.ssoConfig}->>'clientType' IN ('public','confidential')
        AND NOT (${table.ssoConfig} ? 'tokenEndpointAuthMethod' AND ${table.ssoConfig} ? 'tokenEndpointAuthMethods')
        AND (NOT (${table.ssoConfig} ? 'tokenEndpointAuthMethods')
          OR CASE WHEN jsonb_typeof(${table.ssoConfig}->'tokenEndpointAuthMethods') = 'array' THEN
            (${table.ssoConfig}->>'clientType' = 'public'
              AND ${table.ssoConfig}->'tokenEndpointAuthMethods' = '["none"]'::jsonb)
            OR (${table.ssoConfig}->>'clientType' = 'confidential'
              AND ${table.ssoConfig}->'tokenEndpointAuthMethods' <@ '["client_secret_basic","client_secret_post"]'::jsonb
              AND (jsonb_array_length(${table.ssoConfig}->'tokenEndpointAuthMethods') = 1
                OR (jsonb_array_length(${table.ssoConfig}->'tokenEndpointAuthMethods') = 2
                  AND ${table.ssoConfig}->'tokenEndpointAuthMethods'->0 <> ${table.ssoConfig}->'tokenEndpointAuthMethods'->1)))
          ELSE false END)
        AND (NOT (${table.ssoConfig} ? 'tokenEndpointAuthMethod')
          OR (${table.ssoConfig}->>'clientType' = 'public' AND ${table.ssoConfig}->>'tokenEndpointAuthMethod' = 'none')
          OR (${table.ssoConfig}->>'clientType' = 'confidential'
            AND ${table.ssoConfig}->>'tokenEndpointAuthMethod' IN ('client_secret_basic','client_secret_post')))
        AND (NOT (${table.ssoConfig} ? 'pkceRequired')
          OR (jsonb_typeof(${table.ssoConfig}->'pkceRequired') = 'boolean'
            AND (${table.ssoConfig}->>'clientType' = 'confidential' OR ${table.ssoConfig}->'pkceRequired' = 'true'::jsonb)))
        AND jsonb_typeof(${table.ssoConfig}->'redirectUris') = 'array'
        AND jsonb_array_length(${table.ssoConfig}->'redirectUris') > 0
        AND jsonb_typeof(${table.ssoConfig}->'postLogoutRedirectUris') = 'array'
        AND (NOT (${table.ssoConfig} ? 'backchannelLogoutUri')
          OR (jsonb_typeof(${table.ssoConfig}->'backchannelLogoutUri') = 'string'
            AND ${table.ssoConfig}->>'backchannelLogoutUri' ~ '^https?://[^[:space:]#*]+$'))
        AND (NOT (${table.ssoConfig} ? 'backchannelLogoutSessionRequired')
          OR (jsonb_typeof(${table.ssoConfig}->'backchannelLogoutSessionRequired') = 'boolean'
            AND ${table.ssoConfig} ? 'backchannelLogoutUri'))
        AND jsonb_typeof(${table.ssoConfig}->'allowedScopes') = 'array'
        AND ${table.ssoConfig}->'allowedScopes' @> '["openid"]'::jsonb)
      OR (${table.ssoConfig}->>'protocol' = 'custom-sso'
        AND (${table.ssoConfig} - ARRAY['protocol','callbackEndpoints','validRedirectUrls','subjectClaims','refreshToken']) = '{}'::jsonb
        AND jsonb_typeof(${table.ssoConfig}->'callbackEndpoints') = 'array'
        AND jsonb_array_length(${table.ssoConfig}->'callbackEndpoints') > 0
        AND NOT jsonb_path_exists(${table.ssoConfig}->'callbackEndpoints', '$[*] ? (@.type() != "string" || !(@ like_regex "^https?://[^[:space:]#*]+$"))')
        AND jsonb_typeof(${table.ssoConfig}->'validRedirectUrls') = 'array'
        AND jsonb_array_length(${table.ssoConfig}->'validRedirectUrls') > 0
        AND jsonb_typeof(${table.ssoConfig}->'subjectClaims') = 'array'
        AND ${table.ssoConfig}->'subjectClaims' @> '["subjectIdentifier"]'::jsonb)
    )
    AND (NOT (${table.ssoConfig} ? 'refreshToken')
      OR (jsonb_typeof(${table.ssoConfig}->'refreshToken') = 'object'
        AND ((${table.ssoConfig}->'refreshToken') - ARRAY['enabled','accessTokenTtlSeconds','ttlSeconds']) = '{}'::jsonb
        AND jsonb_typeof(${table.ssoConfig}->'refreshToken'->'enabled') = 'boolean'
        AND (NOT ((${table.ssoConfig}->'refreshToken') ? 'accessTokenTtlSeconds')
          OR CASE
            WHEN jsonb_typeof(${table.ssoConfig}->'refreshToken'->'accessTokenTtlSeconds') = 'number'
            THEN trunc((${table.ssoConfig}->'refreshToken'->>'accessTokenTtlSeconds')::numeric) = (${table.ssoConfig}->'refreshToken'->>'accessTokenTtlSeconds')::numeric
              AND (${table.ssoConfig}->'refreshToken'->>'accessTokenTtlSeconds')::numeric BETWEEN 1 AND 315360000
            ELSE false
          END)
        AND (NOT ((${table.ssoConfig}->'refreshToken') ? 'ttlSeconds')
          OR CASE
            WHEN jsonb_typeof(${table.ssoConfig}->'refreshToken'->'ttlSeconds') = 'number'
            THEN trunc((${table.ssoConfig}->'refreshToken'->>'ttlSeconds')::numeric) = (${table.ssoConfig}->'refreshToken'->>'ttlSeconds')::numeric
              AND (${table.ssoConfig}->'refreshToken'->>'ttlSeconds')::numeric BETWEEN 1 AND 315360000
            ELSE false
          END)
        AND CASE
          WHEN (${table.ssoConfig}->'refreshToken') ? 'accessTokenTtlSeconds'
            AND (${table.ssoConfig}->'refreshToken') ? 'ttlSeconds'
            AND jsonb_typeof(${table.ssoConfig}->'refreshToken'->'accessTokenTtlSeconds') = 'number'
            AND jsonb_typeof(${table.ssoConfig}->'refreshToken'->'ttlSeconds') = 'number'
          THEN (${table.ssoConfig}->'refreshToken'->>'accessTokenTtlSeconds')::numeric <= (${table.ssoConfig}->'refreshToken'->>'ttlSeconds')::numeric
          ELSE NOT ((${table.ssoConfig}->'refreshToken') ? 'accessTokenTtlSeconds' AND (${table.ssoConfig}->'refreshToken') ? 'ttlSeconds')
        END))
  )) IS TRUE`,
    ),
  ],
);

const clientSchemaRefinements = {
  ssoConfig: () => ClientSsoConfigSchema.nullable(),
  clientCode: () => ClientCodeSchema,
  status: () => z.enum(ClientStatus),
  extAttributes: () => clientStorageExtAttributesSchema,
};

export const selectClientSchema = createSelectSchema(clients, clientSchemaRefinements);
export const insertClientSchema = createInsertSchema(clients, clientSchemaRefinements).omit({
  id: true,
  createTime: true,
  updateTime: true,
  isDelete: true,
});
export const updateClientSchema = createUpdateSchema(clients, clientSchemaRefinements).omit({
  id: true,
  createTime: true,
  updateTime: true,
  isDelete: true,
});
