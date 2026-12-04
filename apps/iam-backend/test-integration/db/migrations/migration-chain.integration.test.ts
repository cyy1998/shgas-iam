import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { inspect } from "node:util";
import { captureRejection } from "@iam/test-support/assertions";
import { createEmptyPostgresTestHarness } from "@iam/test-support/postgres-test-harness";
import postgres from "postgres";
import { migrateThrough, migrationJournal, migrationsFolder } from "../support/migration-fixture";

test("the complete migration chain initializes an empty database and preserves its journal and data on repeat", async () => {
  await using resources = new AsyncDisposableStack();
  const { sql, close } = await createEmptyPostgresTestHarness({ client: { max: 1, onnotice: () => {} } });
  resources.defer(close);

  const inventory = async () => [
    ...(await sql<{ name: string; oid: string }[]>`
      SELECT relname AS name, oid::text FROM pg_class WHERE relnamespace = 'public'::regnamespace
        AND relkind = 'r' ORDER BY relname
    `),
  ];
  expect(await inventory()).toEqual([]);
  await migrateThrough(sql);

  const journal = await migrationJournal(sql);
  const directories = await readdir(migrationsFolder, { withFileTypes: true });
  const recordedMigrations: string[] = [];
  for (const entry of directories) {
    if (!entry.isDirectory()) continue;
    const folder = join(migrationsFolder, entry.name);
    if (
      (await Bun.file(join(folder, "migration.sql")).exists()) ||
      (await Bun.file(join(folder, "snapshot.json")).exists())
    ) {
      recordedMigrations.push(entry.name);
    }
  }
  expect(journal.map((entry) => entry.name)).toEqual(recordedMigrations.sort());

  const tables = await inventory();
  expect(tables.map((table) => table.name)).toEqual(
    expect.arrayContaining([
      "client_delegation",
      "organization_document",
      "organization_document_outbox",
      "organization_document_rebuild_state",
      "user_document",
      "user_document_outbox",
      "user_document_rebuild_state",
    ]),
  );
  const retiredTables = [
    "delegation_detail",
    "organization_search_change",
    "organization_search_dirty",
    "organization_search_document",
    "privilege",
    "privilege_delegation",
    "role_privilege",
    "user_profile",
    "user_profile_dirty",
  ];
  expect(tables.filter((table) => retiredTables.includes(table.name))).toEqual([]);

  await sql`INSERT INTO client (client_code, client_name, client_secret, ext_attributes)
    VALUES ('migration-marker', 'Marker', 'fixture-secret', '{}')`;
  await migrateThrough(sql);
  expect(await migrationJournal(sql)).toEqual(journal);
  expect(await inventory()).toEqual(tables);
  const [marker] = await sql`SELECT client_name, client_secret FROM client WHERE client_code = 'migration-marker'`;
  expect(marker).toEqual({ client_name: "Marker", client_secret: "fixture-secret" });
});

test("a failed migration connection reports the failure without exposing the credential or connection URL", async () => {
  const password = "fixture-migration-password";
  const databaseUrl = `postgresql://fixture-user:${password}@127.0.0.1:1/iam_test_unavailable`;
  const sql = postgres(databaseUrl, { max: 1, connect_timeout: 5 });
  try {
    const failure = await captureRejection(migrateThrough(sql));
    expect(failure).toMatchObject({ cause: { code: "ECONNREFUSED" } });
    const output = inspect(failure);
    expect(output).not.toContain(password);
    expect(output).not.toContain(databaseUrl);
  } finally {
    await sql.end({ timeout: 5 });
  }
});
