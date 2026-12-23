import { type E2EComposeRun, runComposeCommand } from "./compose-runtime.ts";

const snapshot = "/tmp/iam-e2e-seed.sql";
const database = "iam_e2e";
const resetTestData = `SET LOCAL lock_timeout = '10s';
DELETE FROM pgboss.job;
DO $$
DECLARE
  tables text;
BEGIN
  SELECT string_agg(format('%I.%I', schemaname, tablename), ', ' ORDER BY tablename)
    INTO tables FROM pg_catalog.pg_tables WHERE schemaname = 'public';
  IF tables IS NOT NULL THEN
    EXECUTE 'TRUNCATE TABLE ' || tables || ' RESTART IDENTITY CASCADE';
  END IF;
END $$;
`;

export async function capturePostgresSnapshot(run: E2EComposeRun, signal: AbortSignal) {
  const result = await runComposeCommand(
    run,
    [
      "exec",
      "-T",
      "postgres",
      "sh",
      "-eu",
      "-c",
      `umask 077
{
  printf '%s' "$2"
  pg_dump --username "$3" --schema=public --data-only --disable-triggers "$3"
} > "$1"`,
      "capture-postgres-snapshot",
      snapshot,
      resetTestData,
      database,
    ],
    { signal, timeoutMs: 30_000 },
  );
  if (result.exitCode !== 0) throw new Error(`E2E PostgreSQL snapshot capture failed:\n${result.output}`);
}

export async function restorePostgresSnapshot(run: E2EComposeRun) {
  const result = await runComposeCommand(
    run,
    [
      "exec",
      "-T",
      "postgres",
      "psql",
      "--no-psqlrc",
      "--username",
      database,
      "--dbname",
      database,
      "-v",
      "ON_ERROR_STOP=1",
      "--single-transaction",
      "--file",
      snapshot,
    ],
    { timeoutMs: 40_000 },
  );
  if (result.exitCode !== 0) throw new Error(`E2E PostgreSQL snapshot restore failed:\n${result.output}`);
}
