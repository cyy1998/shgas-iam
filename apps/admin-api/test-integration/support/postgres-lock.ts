import { waitForCondition } from "@iam/test-support/external-test-resources";
import type { Sql } from "postgres";

export async function waitForPostgresLock(sql: Sql, resource: string, minimum = 1) {
  await waitForCondition(
    async () => {
      const [row] = await sql<{ blocked: boolean }[]>`
        select count(distinct waiting.pid) >= ${minimum} as blocked
        from pg_locks waiting
        join pg_locks resource on resource.pid = waiting.pid
        where not waiting.granted
          and resource.database = (select oid from pg_database where datname = current_database())
          and case when ${resource} = 'role-inclusion-graph'
            then not resource.granted and resource.locktype = 'advisory'
            else resource.relation = to_regclass(${resource})
          end
      `;
      return row?.blocked === true;
    },
    { timeoutMs: 2_000, intervalMs: 5, description: `${minimum} PostgreSQL lock waiter(s) on ${resource}` },
  );
}
