import type { DbTransaction } from "@backend/platform/db";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";

export type PostgresTestHarness = Awaited<ReturnType<typeof createPostgresTestHarness>>;

export async function createPostgresTestHarness() {
  let queryCount = 0;
  let isMeasuringQueries = false;
  const pg = await createDrizzlePostgresTestHarness({
    client: {
      max: 1,
      debug() {
        if (isMeasuringQueries) queryCount += 1;
      },
    },
  });
  return {
    ...pg,
    async measureQueries<T>(operation: () => Promise<T>) {
      queryCount = 0;
      isMeasuringQueries = true;
      try {
        const result = await operation();
        return { queryCount, result };
      } finally {
        isMeasuringQueries = false;
      }
    },
    async runInRollback(work: (db: DbTransaction) => Promise<void>) {
      const rollback = new Error("Roll back integration test changes");
      try {
        await pg.db.transaction(async (db) => {
          await work(db);
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
      }
    },
  };
}
