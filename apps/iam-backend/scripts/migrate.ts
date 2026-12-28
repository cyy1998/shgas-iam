import { resolve } from "node:path";
import { migrateDocumentQueues } from "@backend/documents/jobs/queue";
import { runDatabaseMigrations } from "@backend/platform/db/migrate";
import { backendEnvFields } from "@backend/platform/runtime/env-schema";
import { parseMigrationClientSsoSecretPeppers } from "@backend/surfaces/ops/env";

const databaseUrl = backendEnvFields.databaseUrl.safeParse(process.env.DATABASE_URL);
if (!databaseUrl.success) throw new Error("DATABASE_URL must be a PostgreSQL URL");
await runDatabaseMigrations(
  {
    databaseUrl: databaseUrl.data,
    clientSsoSecretPeppers: parseMigrationClientSsoSecretPeppers(process.env),
    migrationsFolder: resolve(import.meta.dir, "../src/platform/db/migrations"),
  },
  migrateDocumentQueues,
);
