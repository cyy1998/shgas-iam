import type { DatabasePoolConfig } from "@backend/platform/runtime/env-schema";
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

export function createDatabasePool(
  url: string,
  { max, idleTimeoutSeconds, connectTimeoutSeconds, statementTimeoutMs }: DatabasePoolConfig,
  applicationName: string,
  { readOnly = false } = {},
) {
  return createOwnedDatabase(url, {
    max,
    ...(idleTimeoutSeconds === undefined ? {} : { idle_timeout: idleTimeoutSeconds }),
    ...(connectTimeoutSeconds === undefined ? {} : { connect_timeout: connectTimeoutSeconds }),
    connection: {
      application_name: applicationName,
      ...(statementTimeoutMs === undefined ? {} : { statement_timeout: statementTimeoutMs }),
      ...(readOnly ? { default_transaction_read_only: true } : {}),
    },
  });
}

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
