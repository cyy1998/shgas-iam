import process from "node:process";
import { fileURLToPath } from "node:url";
import { migrateDocumentQueues } from "@backend/documents/jobs/queue";
import { createDrizzle } from "@backend/platform/db";
import { requireDedicatedPostgresTestTemplate, TEST_POSTGRES_URL_ENV } from "@iam/test-support/postgres-test-harness";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const [templateName] = process.argv.slice(2);
const databaseUrl = process.env[TEST_POSTGRES_URL_ENV];
if (!databaseUrl || !templateName)
  throw new Error("Template setup requires a dedicated PostgreSQL URL and template name");
const templateUrl = requireDedicatedPostgresTestTemplate({
  databaseUrl,
  templateName,
  environment: process.env,
});

const admin = postgres(databaseUrl, { max: 1, connect_timeout: 5 });
try {
  const [existing] = await admin<{ datistemplate: boolean; datallowconn: boolean }[]>`
    SELECT datistemplate, datallowconn FROM pg_database WHERE datname = ${templateName}
  `;
  if (existing) {
    if (!(existing.datistemplate === true && existing.datallowconn === false)) {
      throw new Error(`Refusing to drop PostgreSQL database ${templateName}: it is not a sealed test template`);
    }
    await admin`ALTER DATABASE ${admin(templateName)} IS_TEMPLATE false`;
    await admin`DROP DATABASE ${admin(templateName)} WITH (FORCE)`;
  }
  await admin`CREATE DATABASE ${admin(templateName)} TEMPLATE template0`;
  try {
    const sql = postgres(templateUrl, { max: 1, connect_timeout: 5 });
    try {
      const migrationsFolder = fileURLToPath(new URL("../../../src/platform/db/migrations/", import.meta.url));
      const db = createDrizzle(sql);
      await migrate(db, { migrationsFolder });
      await migrateDocumentQueues(db);
    } finally {
      await sql.end({ timeout: 5 });
    }
  } catch (error) {
    try {
      await admin`DROP DATABASE ${admin(templateName)} WITH (FORCE)`;
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "PostgreSQL test template migration and cleanup failed");
    }
    throw error;
  }
  await admin`ALTER DATABASE ${admin(templateName)} IS_TEMPLATE true ALLOW_CONNECTIONS false`;
} finally {
  await admin.end({ timeout: 5 });
}
