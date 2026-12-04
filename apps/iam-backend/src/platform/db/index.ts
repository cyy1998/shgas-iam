import { drizzle } from "drizzle-orm/postgres-js";
import type postgres from "postgres";
import { relations } from "./relations";

function createDrizzle(client: ReturnType<typeof postgres>) {
  return drizzle({ client, relations });
}

export type Database = ReturnType<typeof createDrizzle>;
export type DbTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type DbClient = Database | DbTransaction;
