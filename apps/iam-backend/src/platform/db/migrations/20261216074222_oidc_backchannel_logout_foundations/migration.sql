CREATE TABLE "oidc_backchannel_logout_delivery" (
	"id" uuid PRIMARY KEY,
	"client_code" varchar(64) NOT NULL,
	"issuer" text NOT NULL,
	"subject_identifier" text NOT NULL,
	"sid" text,
	"backchannel_logout_uri" text NOT NULL,
	"trigger_reason" varchar(64) NOT NULL,
	"status" varchar(16) NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 6 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"processing_token" uuid,
	"processing_started_at" timestamp with time zone,
	"last_http_status" integer,
	"last_error" text,
	"created_at" timestamp with time zone NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "oidc_bcl_delivery_status_check" CHECK ("status" IN ('pending', 'processing', 'delivered', 'failed')),
	CONSTRAINT "oidc_bcl_delivery_processing_check" CHECK (
      ("status" = 'processing' AND "processing_token" IS NOT NULL AND "processing_started_at" IS NOT NULL)
      OR ("status" <> 'processing' AND "processing_token" IS NULL AND "processing_started_at" IS NULL)),
	CONSTRAINT "oidc_bcl_delivery_delivered_check" CHECK (
      ("status" = 'delivered' AND "delivered_at" IS NOT NULL)
      OR ("status" <> 'delivered' AND "delivered_at" IS NULL)),
	CONSTRAINT "oidc_bcl_delivery_attempts_check" CHECK ("attempts" >= 0 AND "max_attempts" >= 1),
	CONSTRAINT "oidc_bcl_delivery_non_empty_check" CHECK (
      length("issuer") > 0 AND length("subject_identifier") > 0 AND length("backchannel_logout_uri") > 0)
);
--> statement-breakpoint
CREATE TABLE "oidc_client_session_issuer" (
	"client_session_id" uuid,
	"issuer" text,
	"created_at" timestamp with time zone NOT NULL,
	"last_issued_at" timestamp with time zone NOT NULL,
	CONSTRAINT "oidc_client_session_issuer_pkey" PRIMARY KEY("client_session_id","issuer"),
	CONSTRAINT "oidc_client_session_issuer_non_empty_check" CHECK (length("issuer") > 0)
);
--> statement-breakpoint
CREATE INDEX "oidc_bcl_delivery_due_idx" ON "oidc_backchannel_logout_delivery" ("next_attempt_at") WHERE "status" = 'pending';--> statement-breakpoint
CREATE INDEX "oidc_bcl_delivery_processing_idx" ON "oidc_backchannel_logout_delivery" ("processing_started_at") WHERE "status" = 'processing';--> statement-breakpoint
CREATE INDEX "oidc_bcl_delivery_cleanup_idx" ON "oidc_backchannel_logout_delivery" ("created_at") WHERE "status" IN ('delivered', 'failed');--> statement-breakpoint
ALTER TABLE "oidc_client_session_issuer" ADD CONSTRAINT "oidc_client_session_issuer_lhrsBIdCcm1Y_fkey" FOREIGN KEY ("client_session_id") REFERENCES "client_session"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "client" DROP CONSTRAINT "client_sso_config_check", ADD CONSTRAINT "client_sso_config_check" CHECK (("sso_config" IS NULL OR (
    jsonb_typeof("sso_config") = 'object' AND (
      ("sso_config"->>'protocol' = 'oidc'
        AND ("sso_config" - ARRAY['protocol','clientType','redirectUris','postLogoutRedirectUris','backchannelLogoutUri','backchannelLogoutSessionRequired','allowedScopes','tokenEndpointAuthMethod','tokenEndpointAuthMethods','pkceRequired','refreshToken']) = '{}'::jsonb
        AND "sso_config"->>'clientType' IN ('public','confidential')
        AND NOT ("sso_config" ? 'tokenEndpointAuthMethod' AND "sso_config" ? 'tokenEndpointAuthMethods')
        AND (NOT ("sso_config" ? 'tokenEndpointAuthMethods')
          OR CASE WHEN jsonb_typeof("sso_config"->'tokenEndpointAuthMethods') = 'array' THEN
            ("sso_config"->>'clientType' = 'public'
              AND "sso_config"->'tokenEndpointAuthMethods' = '["none"]'::jsonb)
            OR ("sso_config"->>'clientType' = 'confidential'
              AND "sso_config"->'tokenEndpointAuthMethods' <@ '["client_secret_basic","client_secret_post"]'::jsonb
              AND (jsonb_array_length("sso_config"->'tokenEndpointAuthMethods') = 1
                OR (jsonb_array_length("sso_config"->'tokenEndpointAuthMethods') = 2
                  AND "sso_config"->'tokenEndpointAuthMethods'->0 <> "sso_config"->'tokenEndpointAuthMethods'->1)))
          ELSE false END)
        AND (NOT ("sso_config" ? 'tokenEndpointAuthMethod')
          OR ("sso_config"->>'clientType' = 'public' AND "sso_config"->>'tokenEndpointAuthMethod' = 'none')
          OR ("sso_config"->>'clientType' = 'confidential'
            AND "sso_config"->>'tokenEndpointAuthMethod' IN ('client_secret_basic','client_secret_post')))
        AND (NOT ("sso_config" ? 'pkceRequired')
          OR (jsonb_typeof("sso_config"->'pkceRequired') = 'boolean'
            AND ("sso_config"->>'clientType' = 'confidential' OR "sso_config"->'pkceRequired' = 'true'::jsonb)))
        AND jsonb_typeof("sso_config"->'redirectUris') = 'array'
        AND jsonb_array_length("sso_config"->'redirectUris') > 0
        AND jsonb_typeof("sso_config"->'postLogoutRedirectUris') = 'array'
        AND (NOT ("sso_config" ? 'backchannelLogoutUri')
          OR (jsonb_typeof("sso_config"->'backchannelLogoutUri') = 'string'
            AND "sso_config"->>'backchannelLogoutUri' ~ '^https?://[^[:space:]#*]+$'))
        AND (NOT ("sso_config" ? 'backchannelLogoutSessionRequired')
          OR (jsonb_typeof("sso_config"->'backchannelLogoutSessionRequired') = 'boolean'
            AND "sso_config" ? 'backchannelLogoutUri'))
        AND jsonb_typeof("sso_config"->'allowedScopes') = 'array'
        AND "sso_config"->'allowedScopes' @> '["openid"]'::jsonb)
      OR ("sso_config"->>'protocol' = 'custom-sso'
        AND ("sso_config" - ARRAY['protocol','callbackEndpoints','validRedirectUrls','subjectClaims','refreshToken']) = '{}'::jsonb
        AND jsonb_typeof("sso_config"->'callbackEndpoints') = 'array'
        AND jsonb_array_length("sso_config"->'callbackEndpoints') > 0
        AND NOT jsonb_path_exists("sso_config"->'callbackEndpoints', '$[*] ? (@.type() != "string" || !(@ like_regex "^https?://[^[:space:]#*]+$"))')
        AND jsonb_typeof("sso_config"->'validRedirectUrls') = 'array'
        AND jsonb_array_length("sso_config"->'validRedirectUrls') > 0
        AND jsonb_typeof("sso_config"->'subjectClaims') = 'array'
        AND "sso_config"->'subjectClaims' @> '["subjectIdentifier"]'::jsonb)
    )
    AND (NOT ("sso_config" ? 'refreshToken')
      OR (jsonb_typeof("sso_config"->'refreshToken') = 'object'
        AND (("sso_config"->'refreshToken') - ARRAY['enabled','accessTokenTtlSeconds','ttlSeconds']) = '{}'::jsonb
        AND jsonb_typeof("sso_config"->'refreshToken'->'enabled') = 'boolean'
        AND (NOT (("sso_config"->'refreshToken') ? 'accessTokenTtlSeconds')
          OR CASE
            WHEN jsonb_typeof("sso_config"->'refreshToken'->'accessTokenTtlSeconds') = 'number'
            THEN trunc(("sso_config"->'refreshToken'->>'accessTokenTtlSeconds')::numeric) = ("sso_config"->'refreshToken'->>'accessTokenTtlSeconds')::numeric
              AND ("sso_config"->'refreshToken'->>'accessTokenTtlSeconds')::numeric BETWEEN 1 AND 315360000
            ELSE false
          END)
        AND (NOT (("sso_config"->'refreshToken') ? 'ttlSeconds')
          OR CASE
            WHEN jsonb_typeof("sso_config"->'refreshToken'->'ttlSeconds') = 'number'
            THEN trunc(("sso_config"->'refreshToken'->>'ttlSeconds')::numeric) = ("sso_config"->'refreshToken'->>'ttlSeconds')::numeric
              AND ("sso_config"->'refreshToken'->>'ttlSeconds')::numeric BETWEEN 1 AND 315360000
            ELSE false
          END)
        AND CASE
          WHEN ("sso_config"->'refreshToken') ? 'accessTokenTtlSeconds'
            AND ("sso_config"->'refreshToken') ? 'ttlSeconds'
            AND jsonb_typeof("sso_config"->'refreshToken'->'accessTokenTtlSeconds') = 'number'
            AND jsonb_typeof("sso_config"->'refreshToken'->'ttlSeconds') = 'number'
          THEN ("sso_config"->'refreshToken'->>'accessTokenTtlSeconds')::numeric <= ("sso_config"->'refreshToken'->>'ttlSeconds')::numeric
          ELSE NOT (("sso_config"->'refreshToken') ? 'accessTokenTtlSeconds' AND ("sso_config"->'refreshToken') ? 'ttlSeconds')
        END))
  )) IS TRUE);