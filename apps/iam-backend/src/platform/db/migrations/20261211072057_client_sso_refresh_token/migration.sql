ALTER TABLE "client" DROP CONSTRAINT "client_sso_config_check", ADD CONSTRAINT "client_sso_config_check" CHECK (("sso_config" IS NULL OR (
    jsonb_typeof("sso_config") = 'object' AND (
      ("sso_config"->>'protocol' = 'oidc'
        AND ("sso_config" - ARRAY['protocol','clientType','redirectUris','postLogoutRedirectUris','allowedScopes','tokenEndpointAuthMethod','pkceRequired','refreshToken']) = '{}'::jsonb
        AND "sso_config"->>'clientType' IN ('public','confidential')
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
              AND ("sso_config"->'refreshToken'->>'accessTokenTtlSeconds') ~ '^[1-9][0-9]{0,8}$'
            THEN ("sso_config"->'refreshToken'->>'accessTokenTtlSeconds')::integer BETWEEN 1 AND 315360000
            ELSE false
          END)
        AND (NOT (("sso_config"->'refreshToken') ? 'ttlSeconds')
          OR CASE
            WHEN jsonb_typeof("sso_config"->'refreshToken'->'ttlSeconds') = 'number'
              AND ("sso_config"->'refreshToken'->>'ttlSeconds') ~ '^[1-9][0-9]{0,8}$'
            THEN ("sso_config"->'refreshToken'->>'ttlSeconds')::integer BETWEEN 1 AND 315360000
            ELSE false
          END)
        AND CASE
          WHEN ("sso_config"->'refreshToken') ? 'accessTokenTtlSeconds'
            AND ("sso_config"->'refreshToken') ? 'ttlSeconds'
            AND jsonb_typeof("sso_config"->'refreshToken'->'accessTokenTtlSeconds') = 'number'
            AND jsonb_typeof("sso_config"->'refreshToken'->'ttlSeconds') = 'number'
            AND ("sso_config"->'refreshToken'->>'accessTokenTtlSeconds') ~ '^[1-9][0-9]{0,8}$'
            AND ("sso_config"->'refreshToken'->>'ttlSeconds') ~ '^[1-9][0-9]{0,8}$'
          THEN ("sso_config"->'refreshToken'->>'accessTokenTtlSeconds')::integer <= ("sso_config"->'refreshToken'->>'ttlSeconds')::integer
          ELSE NOT (("sso_config"->'refreshToken') ? 'accessTokenTtlSeconds' AND ("sso_config"->'refreshToken') ? 'ttlSeconds')
        END))
  )) IS TRUE);