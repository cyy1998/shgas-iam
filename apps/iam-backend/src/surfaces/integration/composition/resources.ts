import type { DbClient } from "@backend/platform/db";
import { relations } from "@backend/platform/db/relations";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { INTERNAL_QUERY_POOL_MAX, PRIMARY_DATABASE_POOL_MAX } from "../database-pool-limits";

export const INTERNAL_STATEMENT_TIMEOUT_MS = 2_000;

export function createDatabaseResource(
  databaseUrl: string,
  applicationName: string,
  { readOnly = false, statementTimeoutMs = INTERNAL_STATEMENT_TIMEOUT_MS } = {},
) {
  const client = postgres(databaseUrl, {
    max: readOnly ? INTERNAL_QUERY_POOL_MAX : PRIMARY_DATABASE_POOL_MAX,
    connect_timeout: 5,
    idle_timeout: 30,
    connection: {
      application_name: applicationName,
      ...(readOnly && { default_transaction_read_only: true, statement_timeout: statementTimeoutMs }),
    },
  });
  return {
    db: drizzle({ client, relations }),
    async withConnection<T>(startQuery: (() => void) | undefined, read: (db: DbClient) => Promise<T>): Promise<T> {
      const connection = await client.reserve();
      try {
        // Wait for a ready connection before handing the request to the driver.
        startQuery?.();
        // postgres.js reserves a tagged SQL function without the pool options Drizzle reads.
        const db = drizzle({ client: Object.assign(connection, { options: client.options }), relations });
        return await read(db);
      } finally {
        connection.release();
      }
    },
    close: () => client.end({ timeout: 5 }),
  };
}
