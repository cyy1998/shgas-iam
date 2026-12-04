import { relations } from "@iam/backend/platform/db/relations";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

export function createE2eDatabase(databaseUrl: string | undefined) {
  if (!databaseUrl) throw new Error("DATABASE_URL is required");

  const client = postgres(databaseUrl);
  return {
    db: drizzle({ client, relations }),
    close: () => client.end({ timeout: 5 }),
  };
}
