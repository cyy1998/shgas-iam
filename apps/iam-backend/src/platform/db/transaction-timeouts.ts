import { type SQL, sql } from "drizzle-orm";

export async function applyTransactionTimeouts(
  tx: { execute(query: SQL): PromiseLike<unknown> },
  { statementTimeoutMs, lockTimeoutMs }: { statementTimeoutMs: number; lockTimeoutMs: number },
) {
  // LOCAL limits disappear on commit and rollback and never widen stricter connection settings.
  await tx.execute(sql`SELECT
    set_config('statement_timeout', least(
      coalesce(nullif(extract(epoch FROM current_setting('statement_timeout')::interval)*1000,0),${statementTimeoutMs}),${statementTimeoutMs}
    )::bigint::text || 'ms',true),
    set_config('lock_timeout', least(
      coalesce(nullif(extract(epoch FROM current_setting('lock_timeout')::interval)*1000,0),${lockTimeoutMs}),${lockTimeoutMs}
    )::bigint::text || 'ms',true)`);
}
