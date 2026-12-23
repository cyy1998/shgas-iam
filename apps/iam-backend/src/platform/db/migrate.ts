import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { Database } from "./database";
import { type MaintenanceDatabaseOptions, withMaintenanceDatabase } from "./maintenance";

export async function runDatabaseMigrations(
  options: MaintenanceDatabaseOptions & { migrationsFolder: string },
  install: (db: Database) => Promise<void>,
) {
  const { migrationsFolder, signal } = options;
  // Drizzle accepts an empty migration directory as a successful no-op.
  const folders = readdirSync(migrationsFolder, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (!folders.length || folders.some(({ name }) => !existsSync(join(migrationsFolder, name, "migration.sql")))) {
    throw new Error("Expected migration folders containing migration.sql");
  }
  return withMaintenanceDatabase("db-migrate", options, async (db) => {
    await migrate(db, { migrationsFolder });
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
