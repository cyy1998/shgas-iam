import { createDrizzlePostgresTestHarness } from "@iam/db/testing";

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
  };
}
