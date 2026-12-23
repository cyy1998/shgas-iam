import { resolve } from "node:path";
import { migrateDocumentQueues } from "@backend/documents/jobs/queue";
import { runDatabaseMigrations } from "@backend/platform/db/migrate";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
await runDatabaseMigrations(
  { databaseUrl, migrationsFolder: resolve(import.meta.dir, "../src/platform/db/migrations") },
  migrateDocumentQueues,
);
