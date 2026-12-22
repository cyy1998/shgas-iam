import { sql } from "drizzle-orm";
import { check, type PgColumn } from "drizzle-orm/pg-core";

export { digest, digestLengthCheck } from "../_shared/columns";

export function protocolCheck(name: string, column: PgColumn) {
  return check(name, sql`${column} IN ('oidc', 'custom_sso')`);
}
