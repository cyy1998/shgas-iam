import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  ClientSsoSecretMigrationError,
  type ClientSsoSecretPepperConfig,
  hashClientSsoSecret,
} from "@backend/platform/runtime/client-sso-secret";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { migrate } from "drizzle-orm/pg-core";
import type { Database, DbTransaction } from "./database";
import { type MaintenanceDatabaseOptions, withMaintenanceDatabase } from "./maintenance";

const dualSlot = "20261216075719_client_sso_secret_dual_slot";

interface MigrationOptions extends MaintenanceDatabaseOptions {
  migrationsFolder: string;
  clientSsoSecretPeppers?: ClientSsoSecretPepperConfig;
}

async function prepareClientSsoDigests(tx: DbTransaction, config?: ClientSsoSecretPepperConfig) {
  const applied = await tx.execute(sql`SELECT 1 FROM drizzle.__drizzle_migrations WHERE name = ${dualSlot}`);
  if (applied.length) return;

  await tx.execute(sql`LOCK TABLE client IN ACCESS EXCLUSIVE MODE`);
  const rows = await tx.execute<{ client_code: string; sso_secret: string | null; valid: boolean }>(sql`
    SELECT client_code, sso_secret, sso_credential_id IS NOT NULL AND isfinite(sso_secret_updated_at) AS valid FROM client
    WHERE sso_secret IS NOT NULL OR sso_credential_id IS NOT NULL OR sso_secret_updated_at IS NOT NULL`);
  if (!rows.length) return;
  if (!config)
    throw new ClientSsoSecretMigrationError(
      "Legacy client SSO credentials require IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON.",
    );
  await tx.execute(sql`CREATE TEMP TABLE client_sso_digests (
    client_code text PRIMARY KEY, digest bytea NOT NULL, pepper_version text NOT NULL
  ) ON COMMIT DROP`);
  for (const { client_code, sso_secret, valid } of rows) {
    if (!valid || !client_code.trim() || !sso_secret?.trim())
      throw new ClientSsoSecretMigrationError(
        "Invalid legacy client SSO credential. Check the secret, credential ID and update time.",
      );
    const { digest, pepperVersion } = hashClientSsoSecret(config, client_code, sso_secret);
    try {
      await tx.execute(
        sql`INSERT INTO pg_temp.client_sso_digests VALUES (${client_code}, ${digest}, ${pepperVersion})`,
      );
    } catch {
      throw new ClientSsoSecretMigrationError("Failed to stage client SSO secret digest.");
    }
  }
}

export async function runDatabaseMigrations(options: MigrationOptions, install: (db: Database) => Promise<void>) {
  const { migrationsFolder, signal } = options;
  // Drizzle accepts an empty migration directory as a successful no-op.
  const folders = readdirSync(migrationsFolder, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (!folders.length || folders.some(({ name }) => !existsSync(join(migrationsFolder, name, "migration.sql")))) {
    throw new Error("Expected migration folders containing migration.sql");
  }
  return withMaintenanceDatabase("db-migrate", options, async (db) => {
    const migrations = readMigrationFiles({ migrationsFolder });
    const dualSlotIndex = migrations.findIndex(({ name }) => name === dualSlot);
    await db.transaction(async (tx) => {
      if (dualSlotIndex >= 0) {
        const legacyMigrations = migrations.slice(0, dualSlotIndex);
        await migrate(legacyMigrations, tx, { migrationsFolder });
        await prepareClientSsoDigests(tx, options.clientSsoSecretPeppers);
        signal?.throwIfAborted();
      }
      await migrate(migrations, tx, { migrationsFolder });
      signal?.throwIfAborted();
    });
    signal?.throwIfAborted();
    await install(db);
    signal?.throwIfAborted();
    const [ledger] = await db.$client<
      { total: number }[]
    >`select count(*)::int as total from drizzle.__drizzle_migrations`;
    if (!ledger?.total) throw new Error("Missing database migration ledger");
    return { total: ledger.total };
  });
}
