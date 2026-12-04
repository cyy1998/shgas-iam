ALTER TABLE "user_document" DROP CONSTRAINT "user_document_document_object_check";--> statement-breakpoint
DROP INDEX "user_document_document_gin_idx";--> statement-breakpoint
DROP INDEX "user_document_username_idx";--> statement-breakpoint
ALTER TABLE "user_document" ADD COLUMN "search_visible" boolean NOT NULL DEFAULT false;--> statement-breakpoint
ALTER TABLE "user_document" ADD COLUMN "username" varchar(64) COLLATE "C";--> statement-breakpoint
ALTER TABLE "user_document" ADD COLUMN "name" varchar(64) COLLATE "C";--> statement-breakpoint
ALTER TABLE "user_document" ADD COLUMN "mobile" varchar(20) COLLATE "C";--> statement-breakpoint
ALTER TABLE "user_document" ADD COLUMN "wx_id" varchar(255) COLLATE "C";--> statement-breakpoint
ALTER TABLE "user_document" ADD COLUMN "user_type" varchar(20) COLLATE "C";--> statement-breakpoint
ALTER TABLE "user_document" ADD COLUMN "status" integer;--> statement-breakpoint
ALTER TABLE "user_document" ADD COLUMN "custom_attributes" jsonb;--> statement-breakpoint
ALTER TABLE "user_document" ADD COLUMN "public_employments" jsonb;--> statement-breakpoint
ALTER TABLE "user_document" ADD COLUMN "employment_roles" jsonb;--> statement-breakpoint
ALTER TABLE "user_document" ADD COLUMN "responsibility_target_org_attrs" jsonb;--> statement-breakpoint
ALTER TABLE "user_document" ADD COLUMN "org_path_codes" text[];--> statement-breakpoint
ALTER TABLE "user_document" ADD COLUMN "role_keys" text[];--> statement-breakpoint
-- All existing physical rows use the old layout, including rows labeled version 2.
UPDATE "user_document" SET "search_visible" = false, "schema_version" = 1;--> statement-breakpoint
ALTER TABLE "user_document" ALTER COLUMN "search_visible" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "user_document" DROP COLUMN "document";--> statement-breakpoint
CREATE INDEX "user_document_username_idx" ON "user_document" ("username","user_id") WHERE "search_visible";--> statement-breakpoint
CREATE INDEX "user_document_org_path_codes_gin_idx" ON "user_document" USING gin ("org_path_codes");--> statement-breakpoint
CREATE INDEX "user_document_role_keys_gin_idx" ON "user_document" USING gin ("role_keys");--> statement-breakpoint
CREATE INDEX "user_document_public_employments_gin_idx" ON "user_document" USING gin ("public_employments" jsonb_path_ops);--> statement-breakpoint
ALTER TABLE "user_document" ADD CONSTRAINT "user_document_v2_visibility_check" CHECK ((CASE WHEN "search_visible" THEN
        "username" IS NOT NULL AND "name" IS NOT NULL
        AND "user_type" IS NOT NULL AND "status" IS NOT NULL
        AND "org_path_codes" IS NOT NULL AND "role_keys" IS NOT NULL
        AND CASE WHEN jsonb_typeof("public_employments") = 'array'
          AND jsonb_typeof("employment_roles") = 'object'
          AND "employment_roles" ? 'global' AND "employment_roles" ? 'clients'
          AND jsonb_typeof("employment_roles"->'global') = 'array'
          AND jsonb_typeof("employment_roles"->'clients') = 'object'
        THEN jsonb_array_length("employment_roles"->'global') = jsonb_array_length("public_employments")
        ELSE FALSE END
      ELSE
        "username" IS NULL AND "name" IS NULL AND "mobile" IS NULL AND "wx_id" IS NULL
        AND "user_type" IS NULL AND "status" IS NULL AND "custom_attributes" IS NULL
        AND "public_employments" IS NULL AND "employment_roles" IS NULL AND "responsibility_target_org_attrs" IS NULL
        AND "org_path_codes" IS NULL AND "role_keys" IS NULL
      END) IS TRUE);--> statement-breakpoint
ALTER TABLE "user_document" ADD CONSTRAINT "user_document_custom_attributes_check" CHECK (("custom_attributes" IS NULL OR
        (jsonb_typeof("custom_attributes") = 'object' AND "custom_attributes" <> '{}'::jsonb)) IS TRUE);--> statement-breakpoint
ALTER TABLE "user_document" ADD CONSTRAINT "user_document_responsibility_target_org_attrs_check" CHECK ((CASE WHEN "responsibility_target_org_attrs" IS NULL THEN TRUE
        WHEN jsonb_typeof("responsibility_target_org_attrs") = 'array'
        THEN jsonb_array_length("responsibility_target_org_attrs") > 0 ELSE FALSE END) IS TRUE);
