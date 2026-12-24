ALTER TABLE "organization"
  DROP CONSTRAINT IF EXISTS "organization_org_code_key",
  DROP CONSTRAINT IF EXISTS "organization_org_code_unique";--> statement-breakpoint
ALTER TABLE "position"
  DROP CONSTRAINT IF EXISTS "position_post_code_key",
  DROP CONSTRAINT IF EXISTS "position_post_code_unique";--> statement-breakpoint
ALTER TABLE "role"
  DROP CONSTRAINT IF EXISTS "role_role_code_key",
  DROP CONSTRAINT IF EXISTS "role_role_code_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "organization_org_code_non_deleted_idx" ON "organization" ("org_code") WHERE "is_delete" = false;--> statement-breakpoint
CREATE UNIQUE INDEX "position_post_code_non_deleted_idx" ON "position" ("post_code") WHERE "is_delete" = false;--> statement-breakpoint
CREATE UNIQUE INDEX "role_role_code_non_deleted_or_system_idx" ON "role" ("role_code") WHERE "is_delete" = false OR "role_code" IN ('iam:admin', 'iam:hr-admin');
