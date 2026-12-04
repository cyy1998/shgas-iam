ALTER TABLE "organization_document" DROP CONSTRAINT "organization_document_object_check";--> statement-breakpoint
ALTER TABLE "organization_document" DROP CONSTRAINT "organization_document_visibility_check";--> statement-breakpoint
DROP INDEX "organization_document_document_gin_idx";--> statement-breakpoint
ALTER TABLE "organization_document" ADD COLUMN "code" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "organization_document" ADD COLUMN "name" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "organization_document" ADD COLUMN "type" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "organization_document" ADD COLUMN "level" integer;--> statement-breakpoint
ALTER TABLE "organization_document" ADD COLUMN "status" integer;--> statement-breakpoint
ALTER TABLE "organization_document" ADD COLUMN "is_virtual" boolean;--> statement-breakpoint
ALTER TABLE "organization_document" ADD COLUMN "is_entity" boolean;--> statement-breakpoint
ALTER TABLE "organization_document" ADD COLUMN "path" jsonb;--> statement-breakpoint
ALTER TABLE "organization_document" ADD COLUMN "custom_attributes" jsonb;--> statement-breakpoint
ALTER TABLE "organization_document" ADD COLUMN "path_codes" text[];--> statement-breakpoint
-- All pre-cutover rows came from the old layout, regardless of their recorded schema version.
-- Keep the publication identity and source version until a v2 worker rebuilds each row.
UPDATE "organization_document" SET "search_visible" = false, "schema_version" = 1;--> statement-breakpoint
ALTER TABLE "organization_document" DROP COLUMN "document";--> statement-breakpoint
CREATE INDEX "organization_document_code_idx" ON "organization_document" ("code") WHERE "search_visible";--> statement-breakpoint
CREATE INDEX "organization_document_path_codes_gin_idx" ON "organization_document" USING gin ("path_codes");--> statement-breakpoint
ALTER TABLE "organization_document" ADD CONSTRAINT "organization_document_v2_visibility_check" CHECK ((CASE WHEN "search_visible" THEN
        "code" IS NOT NULL AND "name" IS NOT NULL AND "type" IS NOT NULL
        AND "level" IS NOT NULL AND "status" IS NOT NULL
        AND "is_virtual" IS NOT NULL AND "is_entity" IS NOT NULL
        AND "path" IS NOT NULL AND "path_codes" IS NOT NULL
        AND CASE WHEN jsonb_typeof("path") = 'array'
          THEN jsonb_array_length("path") BETWEEN 1 AND 5 ELSE FALSE END
      ELSE
        "code" IS NULL AND "name" IS NULL AND "type" IS NULL
        AND "level" IS NULL AND "status" IS NULL
        AND "is_virtual" IS NULL AND "is_entity" IS NULL
        AND "path" IS NULL AND "path_codes" IS NULL AND "custom_attributes" IS NULL
      END) IS TRUE);--> statement-breakpoint
ALTER TABLE "organization_document" ADD CONSTRAINT "organization_document_custom_attributes_check" CHECK (("custom_attributes" IS NULL OR
        (jsonb_typeof("custom_attributes") = 'object' AND "custom_attributes" <> '{}'::jsonb)) IS TRUE);
