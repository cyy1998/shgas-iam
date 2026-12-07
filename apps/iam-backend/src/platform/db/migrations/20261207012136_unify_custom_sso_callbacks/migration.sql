LOCK TABLE "client" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
DO $$
DECLARE
  wildcard_client_code text;
  non_ascii_client_code text;
BEGIN
  SELECT "client_code" INTO wildcard_client_code
  FROM "client"
  WHERE "sso_config"->>'protocol' = 'custom-sso'
    AND "sso_config"->>'callbackType' = 'managed'
    AND EXISTS (
      SELECT 1
      FROM jsonb_array_elements_text("sso_config"->'validRedirectUrls') AS urls(url)
      WHERE substring(btrim(url) FROM '(?i)^https?://[^/?#]+') ~* '(\*|%2a)'
    )
  ORDER BY "client_code"
  LIMIT 1;

  IF wildcard_client_code IS NOT NULL THEN
    RAISE EXCEPTION 'Custom SSO client % has a wildcard redirect host. Supply concrete callbackEndpoints before cutover.', wildcard_client_code;
  END IF;

  SELECT "client_code" INTO non_ascii_client_code
  FROM "client"
  WHERE "sso_config"->>'protocol' = 'custom-sso'
    AND "sso_config"->>'callbackType' = 'managed'
    AND EXISTS (
      SELECT 1
      FROM jsonb_array_elements_text("sso_config"->'validRedirectUrls') AS urls(url)
      WHERE substring(btrim(url) FROM '(?i)^https?://[^/?#]+') ~ '[^[:ascii:]]'
    )
  ORDER BY "client_code"
  LIMIT 1;

  IF non_ascii_client_code IS NOT NULL THEN
    RAISE EXCEPTION 'Custom SSO client % has a non-ASCII redirect host. Supply concrete ASCII/Punycode callbackEndpoints before cutover.', non_ascii_client_code;
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "client" DROP CONSTRAINT "client_sso_config_check";
--> statement-breakpoint
UPDATE "client"
SET "sso_config" = ("sso_config" - 'callbackType' - 'callbackEndpoint')
  || jsonb_build_object('callbackEndpoints', jsonb_build_array(regexp_replace("sso_config"->>'callbackEndpoint', '#$', '')))
WHERE "sso_config"->>'protocol' = 'custom-sso' AND "sso_config"->>'callbackType' = 'business';
--> statement-breakpoint
UPDATE "client"
SET "sso_config" = ("sso_config" - 'callbackType') || jsonb_build_object('callbackEndpoints', (
  SELECT jsonb_agg(origin || CASE "client_code"
    WHEN 'iam' THEN '/portal/sso/callback'
    WHEN 'iam-admin' THEN '/iam-admin/sso/callback'
    ELSE '/sso/callback'
  END ORDER BY origin COLLATE "C")
  FROM (
    SELECT DISTINCT regexp_replace(regexp_replace(
      lower(substring(btrim(url) FROM '(?i)^https?://[^/?#]+')),
      '^(https://.*):0*443$', '\1'
    ), '^(http://.*):0*80$', '\1') AS origin
    FROM jsonb_array_elements_text("sso_config"->'validRedirectUrls') AS urls(url)
  ) AS origins
  HAVING bool_and(origin IS NOT NULL)
))
WHERE "sso_config"->>'protocol' = 'custom-sso' AND "sso_config"->>'callbackType' = 'managed';
--> statement-breakpoint
DO $$
DECLARE
  invalid_client_code text;
BEGIN
  SELECT "client_code" INTO invalid_client_code
  FROM "client"
  WHERE "sso_config"->>'protocol' = 'custom-sso'
    AND (
      jsonb_typeof("sso_config"->'callbackEndpoints') IS DISTINCT FROM 'array'
      OR "sso_config"->'callbackEndpoints' = '[]'::jsonb
      OR jsonb_path_exists("sso_config"->'callbackEndpoints', '$[*] ? (@.type() != "string" || !(@ like_regex "^https?://[^[:space:]#*]+$"))')
    )
  ORDER BY "client_code"
  LIMIT 1;

  IF invalid_client_code IS NOT NULL THEN
    RAISE EXCEPTION 'Custom SSO client % has invalid callbackEndpoints. Supply concrete HTTP(S) callback addresses before cutover.', invalid_client_code;
  END IF;
END $$;
--> statement-breakpoint
UPDATE "client"
SET "sso_secret" = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
    "sso_credential_id" = gen_random_uuid(),
    "sso_secret_updated_at" = CURRENT_TIMESTAMP
WHERE "sso_config"->>'protocol' = 'custom-sso' AND "sso_secret" IS NULL;
--> statement-breakpoint
ALTER TABLE "client" ADD CONSTRAINT "client_sso_config_check" CHECK (("sso_config" IS NULL OR (
    jsonb_typeof("sso_config") = 'object' AND (
      ("sso_config"->>'protocol' = 'oidc'
        AND ("sso_config" - ARRAY['protocol','clientType','redirectUris','postLogoutRedirectUris','allowedScopes']) = '{}'::jsonb
        AND "sso_config"->>'clientType' IN ('public','confidential')
        AND jsonb_typeof("sso_config"->'redirectUris') = 'array'
        AND jsonb_array_length("sso_config"->'redirectUris') > 0
        AND jsonb_typeof("sso_config"->'postLogoutRedirectUris') = 'array'
        AND jsonb_typeof("sso_config"->'allowedScopes') = 'array'
        AND "sso_config"->'allowedScopes' @> '["openid"]'::jsonb)
      OR ("sso_config"->>'protocol' = 'custom-sso'
        AND ("sso_config" - ARRAY['protocol','callbackEndpoints','validRedirectUrls','subjectClaims']) = '{}'::jsonb
        AND jsonb_typeof("sso_config"->'callbackEndpoints') = 'array'
        AND jsonb_array_length("sso_config"->'callbackEndpoints') > 0
        AND NOT jsonb_path_exists("sso_config"->'callbackEndpoints', '$[*] ? (@.type() != "string" || !(@ like_regex "^https?://[^[:space:]#*]+$"))')
        AND jsonb_typeof("sso_config"->'validRedirectUrls') = 'array'
        AND jsonb_array_length("sso_config"->'validRedirectUrls') > 0
        AND jsonb_typeof("sso_config"->'subjectClaims') = 'array'
        AND "sso_config"->'subjectClaims' @> '["subjectIdentifier"]'::jsonb)
    )
  )) IS TRUE);
