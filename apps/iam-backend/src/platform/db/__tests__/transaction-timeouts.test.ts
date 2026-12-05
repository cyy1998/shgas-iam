import { expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import { applyTransactionTimeouts } from "../transaction-timeouts";

test("caps each PostgreSQL setting at the stricter limit for the transaction", async () => {
  const statements: ReturnType<PgDialect["sqlToQuery"]>[] = [];
  const dialect = new PgDialect();
  await applyTransactionTimeouts(
    {
      async execute(statement) {
        statements.push(dialect.sqlToQuery(statement));
      },
    },
    { statementTimeoutMs: 800, lockTimeoutMs: 250 },
  );
  expect(statements).toEqual([
    expect.objectContaining({
      sql: `SELECT
    set_config('statement_timeout', least(
      coalesce(nullif(extract(epoch FROM current_setting('statement_timeout')::interval)*1000,0),$1),$2
    )::bigint::text || 'ms',true),
    set_config('lock_timeout', least(
      coalesce(nullif(extract(epoch FROM current_setting('lock_timeout')::interval)*1000,0),$3),$4
    )::bigint::text || 'ms',true)`,
      params: [800, 800, 250, 250],
    }),
  ]);
});
