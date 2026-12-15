import { sql } from "drizzle-orm";
import { check, customType, type PgColumn } from "drizzle-orm/pg-core";

export const digest = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
  codec: "bytea",
});

export function digestLengthCheck(name: string, column: PgColumn) {
  const length = sql`octet_length(${column}) = 32`;
  return check(name, column.notNull ? length : sql`${column} IS NULL OR ${length}`);
}

export function protocolCheck(name: string, column: PgColumn) {
  return check(name, sql`${column} IN ('oidc', 'custom_sso')`);
}
