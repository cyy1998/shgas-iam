LOCK TABLE "user", organization IN SHARE MODE;
--> statement-breakpoint
LOCK TABLE user_document, organization_document,
  user_document_outbox, organization_document_outbox,
  user_document_rebuild_state, organization_document_rebuild_state IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (
      SELECT status, processed_at, processing_started_at, processing_token, last_error FROM user_document_outbox
      UNION ALL
      SELECT status, processed_at, processing_started_at, processing_token, last_error FROM organization_document_outbox
      UNION ALL
      SELECT status, processed_at, processing_started_at, processing_token, last_error FROM user_document_rebuild_state
      UNION ALL
      SELECT status, processed_at, processing_started_at, processing_token, last_error FROM organization_document_rebuild_state
    ) work
    WHERE status <> 'processed' OR processed_at IS NULL OR processing_started_at IS NOT NULL
      OR processing_token IS NOT NULL OR last_error IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Drain and verify document outboxes and rebuild states before migrating';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "user" u
    FULL JOIN user_document d ON d.user_id = u.id
    FULL JOIN user_document_rebuild_state s ON s.user_id = d.user_id
    WHERE u.id IS NULL OR d.user_id IS NULL OR s.user_id IS NULL
      OR d.source_version <> s.version OR d.schema_version <> 2
      OR d.subject_identifier <> u.subject_identifier OR d.search_visible = u.is_delete
  ) OR EXISTS (
    SELECT 1 FROM organization o
    FULL JOIN organization_document d ON d.organization_id = o.id
    FULL JOIN organization_document_rebuild_state s ON s.organization_id = d.organization_id
    WHERE o.id IS NULL OR d.organization_id IS NULL OR s.organization_id IS NULL
      OR d.source_version <> s.version OR d.schema_version <> 2 OR d.search_visible = o.is_delete
  ) THEN
    RAISE EXCEPTION 'Backfill and verify missing, orphaned or stale document publications before migrating';
  END IF;

  IF EXISTS (
    SELECT 1 FROM (SELECT source->'change' AS change FROM user_document_outbox) changes
    WHERE (CASE
      WHEN change->>'kind' IN ('user', 'employment', 'organization-responsibility-assignment')
        THEN jsonb_typeof(change->'userId') = 'number'
      WHEN change->>'kind' IN ('organization', 'organization-custom-attributes')
        THEN jsonb_typeof(change->'organizationId') = 'number'
      WHEN change->>'kind' = 'position' THEN jsonb_typeof(change->'positionId') = 'number'
      WHEN change->>'kind' = 'role' THEN jsonb_typeof(change->'roleId') = 'number'
      WHEN change->>'kind' = 'role-assignment' THEN jsonb_typeof(change->'targetId') = 'number'
        AND jsonb_typeof(change->'targetType') = 'string'
      WHEN change->>'kind' = 'custom-attribute-definition' THEN jsonb_typeof(change->'attributeCode') = 'string'
        AND jsonb_typeof(change->'entityType') = 'string'
      WHEN change->>'kind' = 'organization-responsibility-type' THEN jsonb_typeof(change->'typeCodes') = 'array'
    END) IS NOT TRUE
  ) THEN
    RAISE EXCEPTION 'Repair invalid user document sources before migrating';
  END IF;

  IF EXISTS (
    WITH receipts AS (
      SELECT 'user' AS kind, source #> '{change,userId}' AS direct_id, rebuild_requests
      FROM user_document_outbox
      UNION ALL
      SELECT 'organization', to_jsonb(organization_id), rebuild_requests FROM organization_document_outbox
    ), publications AS (
      SELECT 'user' AS kind, user_id AS id, source_version FROM user_document
      UNION ALL
      SELECT 'organization', organization_id, source_version FROM organization_document
    )
    SELECT 1 FROM receipts r
    WHERE (r.direct_id IS NOT NULL AND (
      NOT r.rebuild_requests @> jsonb_build_array(jsonb_build_object('targetId', r.direct_id))
      OR (r.kind = 'user' AND jsonb_array_length(r.rebuild_requests) <> 1)
    )) OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(r.rebuild_requests) request
      LEFT JOIN publications p ON p.kind = r.kind AND p.id = CASE
        WHEN pg_input_is_valid(request->>'targetId', 'integer') THEN (request->>'targetId')::integer END
      WHERE p.id IS NULL OR jsonb_typeof(request->'targetId') <> 'number'
        OR jsonb_typeof(request->'version') IS DISTINCT FROM 'string'
        OR request->>'version' !~ '^[1-9][0-9]*$'
        OR CASE WHEN pg_input_is_valid(request->>'version', 'bigint')
          THEN (request->>'version')::bigint > p.source_version ELSE true END
    ) OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(r.rebuild_requests) request
      GROUP BY request->'targetId' HAVING count(*) > 1
    )
  ) THEN
    RAISE EXCEPTION 'Repair invalid or unfulfilled document outbox receipts before migrating';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "organization_document" ADD COLUMN "requested_version" bigint;--> statement-breakpoint
ALTER TABLE "organization_document" ADD COLUMN "dirty_at" timestamp;--> statement-breakpoint
ALTER TABLE "user_document" ADD COLUMN "requested_version" bigint;--> statement-breakpoint
ALTER TABLE "user_document" ADD COLUMN "dirty_at" timestamp;--> statement-breakpoint
UPDATE organization_document SET requested_version = source_version;--> statement-breakpoint
UPDATE user_document SET requested_version = source_version;--> statement-breakpoint
ALTER TABLE organization_document ALTER COLUMN requested_version SET NOT NULL;--> statement-breakpoint
ALTER TABLE user_document ALTER COLUMN requested_version SET NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_document" ALTER COLUMN "schema_version" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_document" ALTER COLUMN "source_version" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_document" ALTER COLUMN "rebuilt_at" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "organization_document" ALTER COLUMN "rebuilt_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "user_document" ALTER COLUMN "subject_identifier" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "user_document" ALTER COLUMN "schema_version" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "user_document" ALTER COLUMN "source_version" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "user_document" ALTER COLUMN "published_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_document" ADD CONSTRAINT "organization_document_requested_version_check" CHECK ("requested_version" > 0 AND "source_version" <= "requested_version");--> statement-breakpoint
ALTER TABLE "organization_document" ADD CONSTRAINT "organization_document_dirty_at_check" CHECK (("dirty_at" IS NOT NULL) = ("source_version" IS DISTINCT FROM "requested_version"));--> statement-breakpoint
ALTER TABLE "organization_document" ADD CONSTRAINT "organization_document_publication_check" CHECK (("schema_version" IS NULL) = ("source_version" IS NULL)
        AND ("rebuilt_at" IS NULL) = ("source_version" IS NULL)
        AND ("source_version" IS NOT NULL OR NOT "search_visible"));--> statement-breakpoint
ALTER TABLE "user_document" ADD CONSTRAINT "user_document_requested_version_check" CHECK ("requested_version" > 0 AND "source_version" <= "requested_version");--> statement-breakpoint
ALTER TABLE "user_document" ADD CONSTRAINT "user_document_dirty_at_check" CHECK (("dirty_at" IS NOT NULL) = ("source_version" IS DISTINCT FROM "requested_version"));--> statement-breakpoint
ALTER TABLE "user_document" ADD CONSTRAINT "user_document_publication_check" CHECK (("schema_version" IS NULL) = ("source_version" IS NULL)
        AND ("published_at" IS NULL) = ("source_version" IS NULL)
        AND ("subject_identifier" IS NULL) = ("source_version" IS NULL)
        AND ("source_version" IS NOT NULL OR NOT "search_visible"));--> statement-breakpoint
DROP TABLE "user_document_rebuild_state";--> statement-breakpoint
DROP TABLE "organization_document_outbox";--> statement-breakpoint
DROP TABLE "organization_document_rebuild_state";--> statement-breakpoint
DROP TABLE "user_document_outbox";
