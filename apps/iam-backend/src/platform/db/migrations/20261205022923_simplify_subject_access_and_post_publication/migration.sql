DROP TABLE "subject_access_transition";--> statement-breakpoint
ALTER TABLE "user_document_rebuild_state" DROP CONSTRAINT "user_document_rebuild_state_post_publication_check";--> statement-breakpoint
DROP INDEX "user_document_rebuild_state_post_publication_idx";--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "access_version" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "user_document_rebuild_state" DROP COLUMN "post_publication_version";--> statement-breakpoint
ALTER TABLE "user_document_rebuild_state" DROP COLUMN "post_publication_status";--> statement-breakpoint
ALTER TABLE "user_document_rebuild_state" DROP COLUMN "post_publication_token";--> statement-breakpoint
ALTER TABLE "user_document_rebuild_state" DROP COLUMN "post_publication_started_at";--> statement-breakpoint
ALTER TABLE "user_document_rebuild_state" DROP COLUMN "post_publication_completed_at";--> statement-breakpoint
ALTER TABLE "user_document_rebuild_state" DROP COLUMN "post_publication_error";--> statement-breakpoint
ALTER TABLE "user_document_rebuild_state" DROP COLUMN "post_publication_attempts";--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_access_version_positive_check" CHECK ("access_version" > 0);