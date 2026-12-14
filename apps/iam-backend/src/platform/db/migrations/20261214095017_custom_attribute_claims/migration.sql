UPDATE "client"
SET "sso_config" = jsonb_set(
  "sso_config",
  '{subjectClaims}',
  ("sso_config"->'subjectClaims') || '["profile:custom_attributes"]'::jsonb
)
WHERE "client_code" <> 'iam'
  AND "sso_config"->>'protocol' = 'custom-sso'
  AND NOT ("sso_config"->'subjectClaims' @> '["profile:custom_attributes"]'::jsonb);
--> statement-breakpoint
UPDATE "client"
SET "sso_config" = jsonb_set(
  "sso_config",
  '{allowedScopes}',
  ("sso_config"->'allowedScopes') || '["iam:custom_attributes"]'::jsonb
)
WHERE "sso_config"->>'protocol' = 'oidc'
  AND "sso_config"->'allowedScopes' @> '["profile"]'::jsonb
  AND NOT ("sso_config"->'allowedScopes' @> '["iam:custom_attributes"]'::jsonb);
