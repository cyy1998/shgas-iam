CREATE TABLE "client_sso_secret" (
	"credential_id" uuid PRIMARY KEY,
	"client_code" varchar(64) NOT NULL,
	"slot" varchar(16) NOT NULL,
	"digest" bytea NOT NULL,
	"pepper_version" varchar(32) NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "client_sso_secret_slot_check" CHECK ("slot" IN ('current', 'previous')),
	CONSTRAINT "client_sso_secret_digest_length_check" CHECK (octet_length("digest") = 32),
	CONSTRAINT "client_sso_secret_pepper_version_check" CHECK (length("pepper_version") > 0),
	CONSTRAINT "client_sso_secret_slot_expiry_check" CHECK (("slot" = 'current' AND "expires_at" IS NULL)
      OR ("slot" = 'previous' AND "expires_at" IS NOT NULL AND "expires_at" > "created_at"))
);
--> statement-breakpoint
LOCK TABLE "client" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
DO $$
DECLARE
  expected bigint;
  migrated bigint;
BEGIN
  SELECT count(*) INTO expected FROM client
  WHERE sso_secret IS NOT NULL OR sso_credential_id IS NOT NULL OR sso_secret_updated_at IS NOT NULL;
  IF expected = 0 THEN
    RETURN;
  END IF;
  IF to_regclass('pg_temp.client_sso_digests') IS NULL THEN
    RAISE EXCEPTION 'Legacy client SSO credentials require the IAM migration command';
  END IF;

  INSERT INTO client_sso_secret (credential_id, client_code, slot, digest, pepper_version, created_at)
  SELECT c.sso_credential_id, c.client_code, 'current', d.digest, d.pepper_version, c.sso_secret_updated_at
  FROM client c JOIN pg_temp.client_sso_digests d USING (client_code)
  WHERE c.sso_secret IS NOT NULL;
  GET DIAGNOSTICS migrated = ROW_COUNT;
  IF migrated <> expected THEN
    RAISE EXCEPTION 'Incomplete client SSO credential migration';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "client" DROP CONSTRAINT "client_sso_credential_check";--> statement-breakpoint
ALTER TABLE "client" DROP COLUMN "sso_secret";--> statement-breakpoint
ALTER TABLE "client" DROP COLUMN "sso_credential_id";--> statement-breakpoint
ALTER TABLE "client" DROP COLUMN "sso_secret_updated_at";--> statement-breakpoint
CREATE UNIQUE INDEX "client_sso_secret_active_slot_uq" ON "client_sso_secret" ("client_code","slot") WHERE "revoked_at" IS NULL;--> statement-breakpoint
ALTER TABLE "client_sso_secret" ADD CONSTRAINT "client_sso_secret_client_code_client_client_code_fkey" FOREIGN KEY ("client_code") REFERENCES "client"("client_code") ON DELETE CASCADE;