CREATE TABLE "access_token" (
	"token_digest" bytea PRIMARY KEY,
	"token_id" uuid NOT NULL,
	"user_session_id" uuid NOT NULL,
	"client_code" varchar(64) NOT NULL,
	"protocol" varchar(16) NOT NULL,
	"client_session_id" uuid NOT NULL,
	"refresh_family_id" uuid,
	"issuer" text,
	"scope" text,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "access_token_digest_length_check" CHECK (octet_length("token_digest") = 32),
	CONSTRAINT "access_token_protocol_check" CHECK ("protocol" IN ('oidc', 'custom_sso')),
	CONSTRAINT "access_token_expiry_check" CHECK ("expires_at" > "issued_at"),
	CONSTRAINT "access_token_protocol_fields_check" CHECK (("protocol" = 'oidc' AND "issuer" IS NOT NULL AND "scope" IS NOT NULL)
        OR ("protocol" = 'custom_sso' AND "issuer" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "authorization_code" (
	"code_digest" bytea PRIMARY KEY,
	"user_session_id" uuid NOT NULL,
	"client_code" varchar(64) NOT NULL,
	"protocol" varchar(16) NOT NULL,
	"client_session_id" uuid NOT NULL,
	"issuer" text,
	"payload" jsonb NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"issued_token_digest" bytea,
	"issued_refresh_family_id" uuid,
	CONSTRAINT "authorization_code_digest_length_check" CHECK (octet_length("code_digest") = 32),
	CONSTRAINT "authorization_code_protocol_check" CHECK ("protocol" IN ('oidc', 'custom_sso')),
	CONSTRAINT "authorization_code_payload_object_check" CHECK (jsonb_typeof("payload") = 'object'),
	CONSTRAINT "authorization_code_expiry_check" CHECK ("expires_at" > "issued_at"),
	CONSTRAINT "authorization_code_issued_digest_length_check" CHECK ("issued_token_digest" IS NULL OR octet_length("issued_token_digest") = 32),
	CONSTRAINT "authorization_code_consumed_check" CHECK ("consumed_at" IS NOT NULL OR ("issued_token_digest" IS NULL AND "issued_refresh_family_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "client_session" (
	"id" uuid PRIMARY KEY,
	"user_session_id" uuid NOT NULL,
	"client_code" varchar(64) NOT NULL,
	"protocol" varchar(16) NOT NULL,
	"user_id" integer NOT NULL,
	"authorized_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "client_session_protocol_check" CHECK ("protocol" IN ('oidc', 'custom_sso')),
	CONSTRAINT "client_session_expiry_check" CHECK ("expires_at" > "created_at"),
	CONSTRAINT "client_session_revoked_check" CHECK ("revoked_at" IS NULL OR "revoked_at" >= "created_at")
);
--> statement-breakpoint
CREATE TABLE "login_failure_event" (
	"id" bigserial PRIMARY KEY,
	"user_id" integer NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "login_failure_event_expiry_check" CHECK ("expires_at" > "occurred_at")
);
--> statement-breakpoint
CREATE TABLE "login_restriction" (
	"user_id" integer PRIMARY KEY,
	"trigger_method" varchar(32) NOT NULL,
	"restricted_until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "protocol_transient_state" (
	"kind" varchar(24),
	"handle_digest" bytea,
	"browser_digest" bytea NOT NULL,
	"csrf_digest" bytea,
	"completion_digest" text,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "protocol_transient_state_pkey" PRIMARY KEY("kind","handle_digest"),
	CONSTRAINT "protocol_transient_state_kind_check" CHECK ("kind" IN ('custom_sso_cont', 'oidc_cont', 'oidc_logout')),
	CONSTRAINT "protocol_transient_state_handle_digest_length_check" CHECK (octet_length("handle_digest") = 32),
	CONSTRAINT "protocol_transient_state_browser_digest_length_check" CHECK (octet_length("browser_digest") = 32),
	CONSTRAINT "protocol_transient_state_csrf_digest_length_check" CHECK ("csrf_digest" IS NULL OR octet_length("csrf_digest") = 32),
	CONSTRAINT "protocol_transient_state_payload_object_check" CHECK (jsonb_typeof("payload") = 'object'),
	CONSTRAINT "protocol_transient_state_expiry_check" CHECK ("expires_at" > "created_at")
);
--> statement-breakpoint
CREATE TABLE "refresh_token_family" (
	"id" uuid PRIMARY KEY,
	"user_session_id" uuid NOT NULL,
	"client_code" varchar(64) NOT NULL,
	"protocol" varchar(16) NOT NULL,
	"client_session_id" uuid NOT NULL,
	"status" varchar(16) DEFAULT 'active' NOT NULL,
	"current_generation" integer DEFAULT 1 NOT NULL,
	"current_token_digest" bytea NOT NULL,
	"previous_token_digest" bytea,
	"grace_until" timestamp with time zone,
	"grace_fingerprint" text,
	"grace_sealed_payload" text,
	"metadata" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"replay_retention_expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "refresh_token_family_protocol_check" CHECK ("protocol" IN ('oidc', 'custom_sso')),
	CONSTRAINT "refresh_token_family_status_check" CHECK ("status" IN ('active', 'revoked')),
	CONSTRAINT "refresh_token_family_generation_check" CHECK ("current_generation" >= 1),
	CONSTRAINT "refresh_token_family_current_digest_length_check" CHECK (octet_length("current_token_digest") = 32),
	CONSTRAINT "refresh_token_family_previous_digest_length_check" CHECK ("previous_token_digest" IS NULL OR octet_length("previous_token_digest") = 32),
	CONSTRAINT "refresh_token_family_metadata_object_check" CHECK (jsonb_typeof("metadata") = 'object'),
	CONSTRAINT "refresh_token_family_expiry_check" CHECK ("expires_at" > "created_at"),
	CONSTRAINT "refresh_token_family_retention_check" CHECK ("replay_retention_expires_at" >= "expires_at"),
	CONSTRAINT "refresh_token_family_revoked_check" CHECK (("status" = 'active' AND "revoked_at" IS NULL)
        OR ("status" = 'revoked' AND "revoked_at" IS NOT NULL)),
	CONSTRAINT "refresh_token_family_previous_generation_check" CHECK (("current_generation" = 1 AND "previous_token_digest" IS NULL)
        OR ("current_generation" > 1 AND "previous_token_digest" IS NOT NULL)),
	CONSTRAINT "refresh_token_family_grace_check" CHECK (("grace_until" IS NULL) = ("grace_fingerprint" IS NULL)
        AND ("grace_until" IS NULL) = ("grace_sealed_payload" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "refresh_token" (
	"token_digest" bytea PRIMARY KEY,
	"family_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"client_code" varchar(64) NOT NULL,
	"status" varchar(16) DEFAULT 'active' NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"used_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "refresh_token_digest_length_check" CHECK (octet_length("token_digest") = 32),
	CONSTRAINT "refresh_token_generation_check" CHECK ("generation" >= 1),
	CONSTRAINT "refresh_token_status_check" CHECK ("status" IN ('active', 'used')),
	CONSTRAINT "refresh_token_expiry_check" CHECK ("expires_at" > "issued_at"),
	CONSTRAINT "refresh_token_used_check" CHECK (("status" = 'active' AND "used_at" IS NULL)
        OR ("status" = 'used' AND "used_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "user_session" (
	"id" uuid PRIMARY KEY,
	"token_digest" bytea NOT NULL,
	"user_id" integer NOT NULL,
	"access_version" bigint NOT NULL,
	"auth_time" timestamp with time zone NOT NULL,
	"amr" text[] NOT NULL,
	"origin_ip" varchar(64),
	"origin_user_agent" varchar(512),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_reason" varchar(32),
	CONSTRAINT "user_session_token_digest_length_check" CHECK (octet_length("token_digest") = 32),
	CONSTRAINT "user_session_access_version_positive_check" CHECK ("access_version" > 0),
	CONSTRAINT "user_session_expiry_check" CHECK ("expires_at" > "created_at"),
	CONSTRAINT "user_session_revoked_check" CHECK ("revoked_at" IS NULL OR "revoked_at" >= "created_at")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "access_token_id_uq" ON "access_token" ("token_id");--> statement-breakpoint
CREATE INDEX "access_token_expires_at_idx" ON "access_token" ("expires_at");--> statement-breakpoint
CREATE INDEX "access_token_refresh_family_id_idx" ON "access_token" ("refresh_family_id") WHERE "refresh_family_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "access_token_client_session_id_idx" ON "access_token" ("client_session_id");--> statement-breakpoint
CREATE INDEX "authorization_code_expires_at_idx" ON "authorization_code" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "client_session_active_slot_uq" ON "client_session" ("user_session_id","client_code") WHERE "revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "client_session_client_active_idx" ON "client_session" ("client_code") WHERE "revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "client_session_user_active_idx" ON "client_session" ("user_id","created_at" DESC NULLS LAST) WHERE "revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "client_session_user_session_active_idx" ON "client_session" ("user_session_id") WHERE "revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "login_failure_event_user_occurred_at_idx" ON "login_failure_event" ("user_id","occurred_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "login_failure_event_expires_at_idx" ON "login_failure_event" ("expires_at");--> statement-breakpoint
CREATE INDEX "login_restriction_restricted_until_idx" ON "login_restriction" ("restricted_until" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "protocol_transient_state_expires_at_idx" ON "protocol_transient_state" ("expires_at");--> statement-breakpoint
CREATE INDEX "refresh_token_family_retention_expires_idx" ON "refresh_token_family" ("replay_retention_expires_at");--> statement-breakpoint
CREATE INDEX "refresh_token_family_client_session_id_idx" ON "refresh_token_family" ("client_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "refresh_token_family_generation_uq" ON "refresh_token" ("family_id","generation");--> statement-breakpoint
CREATE INDEX "refresh_token_expires_at_idx" ON "refresh_token" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "user_session_token_digest_uq" ON "user_session" ("token_digest");--> statement-breakpoint
CREATE INDEX "user_session_active_expires_idx" ON "user_session" ("expires_at" DESC NULLS LAST) WHERE "revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "user_session_user_active_expires_idx" ON "user_session" ("user_id","expires_at" DESC NULLS LAST) WHERE "revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "user_session_expires_at_idx" ON "user_session" ("expires_at");--> statement-breakpoint
ALTER TABLE "access_token" ADD CONSTRAINT "access_token_user_session_id_user_session_id_fkey" FOREIGN KEY ("user_session_id") REFERENCES "user_session"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "access_token" ADD CONSTRAINT "access_token_client_session_id_client_session_id_fkey" FOREIGN KEY ("client_session_id") REFERENCES "client_session"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "access_token" ADD CONSTRAINT "access_token_refresh_family_id_refresh_token_family_id_fkey" FOREIGN KEY ("refresh_family_id") REFERENCES "refresh_token_family"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "authorization_code" ADD CONSTRAINT "authorization_code_user_session_id_user_session_id_fkey" FOREIGN KEY ("user_session_id") REFERENCES "user_session"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "authorization_code" ADD CONSTRAINT "authorization_code_client_session_id_client_session_id_fkey" FOREIGN KEY ("client_session_id") REFERENCES "client_session"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "authorization_code" ADD CONSTRAINT "authorization_code_issued_refresh_family_id_fkey" FOREIGN KEY ("issued_refresh_family_id") REFERENCES "refresh_token_family"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "client_session" ADD CONSTRAINT "client_session_user_session_id_user_session_id_fkey" FOREIGN KEY ("user_session_id") REFERENCES "user_session"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "client_session" ADD CONSTRAINT "client_session_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "login_failure_event" ADD CONSTRAINT "login_failure_event_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "login_restriction" ADD CONSTRAINT "login_restriction_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "refresh_token_family" ADD CONSTRAINT "refresh_token_family_user_session_id_user_session_id_fkey" FOREIGN KEY ("user_session_id") REFERENCES "user_session"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "refresh_token_family" ADD CONSTRAINT "refresh_token_family_client_session_id_client_session_id_fkey" FOREIGN KEY ("client_session_id") REFERENCES "client_session"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "refresh_token" ADD CONSTRAINT "refresh_token_family_id_refresh_token_family_id_fkey" FOREIGN KEY ("family_id") REFERENCES "refresh_token_family"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_session" ADD CONSTRAINT "user_session_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "user_session" SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05);
--> statement-breakpoint
ALTER TABLE "client_session" SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05);
--> statement-breakpoint
ALTER TABLE "refresh_token_family" SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05);
--> statement-breakpoint
ALTER TABLE "refresh_token" SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05);
--> statement-breakpoint
ALTER TABLE "access_token" SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05);
--> statement-breakpoint
ALTER TABLE "authorization_code" SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05);
--> statement-breakpoint
ALTER TABLE "protocol_transient_state" SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05);
--> statement-breakpoint
ALTER TABLE "login_failure_event" SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05);
--> statement-breakpoint
ALTER TABLE "login_restriction" SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05);
