ALTER TABLE "user_session" ADD COLUMN "sid_seed" bytea;--> statement-breakpoint
ALTER TABLE "user_session" ADD CONSTRAINT "user_session_sid_seed_length_check" CHECK ("sid_seed" IS NULL OR octet_length("sid_seed") = 32);--> statement-breakpoint
ALTER TABLE "client" DROP CONSTRAINT "client_sso_config_check", ADD CONSTRAINT "client_sso_config_check" CHECK (("sso_config" IS NULL OR (
    jsonb_typeof("sso_config") = 'object' AND (
      ("sso_config"->>'protocol' = 'oidc'
        AND ("sso_config" - ARRAY['protocol','clientType','redirectUris','postLogoutRedirectUris','allowedScopes','tokenEndpointAuthMethod','tokenEndpointAuthMethods','pkceRequired','refreshToken']) = '{}'::jsonb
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
  )) IS TRUE);--> statement-breakpoint
ALTER TABLE "protocol_transient_state" DROP CONSTRAINT "protocol_transient_state_kind_check", ADD CONSTRAINT "protocol_transient_state_kind_check" CHECK ("kind" IN ('custom_sso_cont', 'oidc_cont', 'oidc_logout', 'sso_trusted_resume'));