import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { relations } from "./relations";

export function createDrizzle(client: ReturnType<typeof postgres>) {
  return drizzle({ client, relations });
}

export type Database = ReturnType<typeof createDrizzle>;
export type DbTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type DbClient = Database | DbTransaction;
export type OwnedDatabaseOptions = Parameters<typeof postgres>[1];

export function createOwnedDatabase(url: string, options?: OwnedDatabaseOptions) {
  const client = postgres(url, options);
  const db = createDrizzle(client);
  return {
    db,
    close: (timeout = 5) => client.end({ timeout }),
  };
}

export async function verifyDatabaseConnection(db: Database) {
  await db.execute(sql`SELECT 1`);
}
