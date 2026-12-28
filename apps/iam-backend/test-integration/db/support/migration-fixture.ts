import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PostgresTestHarness } from "@iam/test-support/postgres-test-harness";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";

export const migrationsFolder = fileURLToPath(new URL("../../../src/platform/db/migrations/", import.meta.url));

export async function migrateThrough(sql: PostgresTestHarness["sql"], lastMigration?: string) {
  const db = drizzle({ client: sql });
  if (lastMigration === undefined) {
    await migrate(db, { migrationsFolder });
    return;
  }

  await withMigrationPrefix(lastMigration, (folder) => migrate(db, { migrationsFolder: folder }));
}

export async function withMigrationPrefix(lastMigration: string, run: (folder: string) => Promise<unknown>) {
  const directories = await readdir(migrationsFolder, { withFileTypes: true });
  const prefix = directories.filter((entry) => entry.isDirectory() && entry.name <= lastMigration);
  const stagedFolder = await mkdtemp(join(tmpdir(), "iam-db-migration-prefix-"));
  try {
    await Promise.all(
      prefix.map(async ({ name }) => {
        await mkdir(join(stagedFolder, name));
        await symlink(join(migrationsFolder, name, "migration.sql"), join(stagedFolder, name, "migration.sql"));
      }),
    );
    await run(stagedFolder);
  } finally {
    await rm(stagedFolder, { recursive: true });
  }
}

export async function migrationJournal(sql: PostgresTestHarness["sql"]) {
  return [
    ...(await sql<{ id: number; name: string; hash: string }[]>`
    SELECT id, name, hash FROM drizzle.__drizzle_migrations ORDER BY id
  `),
  ];
}
