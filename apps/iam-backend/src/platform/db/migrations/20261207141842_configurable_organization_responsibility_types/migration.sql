CREATE TABLE "organization_responsibility_type" (
	"id" serial PRIMARY KEY,
	"code" varchar(64) NOT NULL CONSTRAINT "organization_responsibility_type_code_unique" UNIQUE,
	"name" varchar(128) NOT NULL,
	"description" text,
	"assignment_cardinality" varchar(16) NOT NULL,
	"display_order" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"create_time" timestamp DEFAULT now() NOT NULL,
	"update_time" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "organization_responsibility_type_code_cardinality_unique" UNIQUE("code","assignment_cardinality"),
	CONSTRAINT "organization_responsibility_type_code_check" CHECK ("code" ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "organization_responsibility_type_name_check" CHECK (length(btrim("name")) > 0),
	CONSTRAINT "organization_responsibility_type_assignment_cardinality_check" CHECK ("assignment_cardinality" IN ('single', 'multiple'))
);
--> statement-breakpoint
INSERT INTO "organization_responsibility_type" ("code", "name", "description", "assignment_cardinality", "display_order", "enabled")
VALUES
  ('head', '负责人', '对目标组织承担负责人责任。', 'single', 10, true),
  ('supervising', '分管领导', '对目标组织承担分管领导责任。', 'multiple', 20, true)
ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
ALTER TABLE "organization_responsibility_assignment" DROP CONSTRAINT "organization_responsibility_assignment_type_code_check";
--> statement-breakpoint
DROP INDEX "org_resp_assignment_open_head_unique_idx";
--> statement-breakpoint
DROP INDEX "org_resp_assignment_open_supervising_unique_idx";
--> statement-breakpoint
ALTER TABLE "organization_responsibility_assignment" ALTER COLUMN "type_code" SET DATA TYPE varchar(64) USING "type_code"::varchar(64);
--> statement-breakpoint
ALTER TABLE "organization_responsibility_assignment" ADD COLUMN "open_cardinality" varchar(16);
--> statement-breakpoint
UPDATE "organization_responsibility_assignment"
SET "open_cardinality" = CASE
  WHEN "status" IN (1, 2) AND "type_code" = 'head' THEN 'single'
  WHEN "status" IN (1, 2) AND "type_code" = 'supervising' THEN 'multiple'
  ELSE NULL
END;
--> statement-breakpoint
ALTER TABLE "organization_responsibility_assignment" ADD CONSTRAINT "organization_responsibility_assignment_open_cardinality_check" CHECK ((
        "status" IN (
          1,
          2
        )
        AND "open_cardinality" IS NOT NULL
        AND "open_cardinality" IN ('single', 'multiple')
      ) OR (
        "status" = 3
        AND "open_cardinality" IS NULL
      ));
--> statement-breakpoint
ALTER TABLE "organization_responsibility_assignment" ADD CONSTRAINT "org_resp_assignment_type_code_fkey" FOREIGN KEY ("type_code") REFERENCES "organization_responsibility_type"("code");
--> statement-breakpoint
ALTER TABLE "organization_responsibility_assignment" ADD CONSTRAINT "org_resp_assignment_open_cardinality_fkey" FOREIGN KEY ("type_code","open_cardinality") REFERENCES "organization_responsibility_type"("code","assignment_cardinality") ON UPDATE CASCADE;
--> statement-breakpoint
CREATE UNIQUE INDEX "org_resp_assignment_open_single_unique_idx" ON "organization_responsibility_assignment" ("target_organization_id","type_code") WHERE "open_cardinality" = 'single';
--> statement-breakpoint
CREATE UNIQUE INDEX "org_resp_assignment_open_multiple_unique_idx" ON "organization_responsibility_assignment" ("target_organization_id","type_code","employment_id") WHERE "open_cardinality" = 'multiple';
--> statement-breakpoint
CREATE INDEX "org_resp_assignment_open_type_cardinality_idx" ON "organization_responsibility_assignment" ("type_code","open_cardinality") WHERE "open_cardinality" IS NOT NULL;
