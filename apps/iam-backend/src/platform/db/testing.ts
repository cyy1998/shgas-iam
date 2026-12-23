import { afterAll, beforeAll, beforeEach } from "bun:test";
import { createTestResourceCleanupStack } from "@iam/test-support/external-test-resources";
import { createPostgresTestHarness, type PostgresTestHarnessOptions } from "@iam/test-support/postgres-test-harness";
import { createDrizzle } from "./index";

export * from "./testing/seed.ts";

export async function createDrizzlePostgresTestHarness(options: PostgresTestHarnessOptions = {}) {
  const harness = await createPostgresTestHarness(options);
  const resources = createTestResourceCleanupStack();
  resources.registerCleanup(harness.close);
  try {
    return {
      ...harness,
      db: createDrizzle(harness.sql),
      async reset() {
        await harness.reset();
        await harness.sql`DELETE FROM pgboss.job`;
      },
    };
  } catch (error) {
    return await resources.cleanupAfterFailure(error);
  }
}

export type DrizzlePostgresTestHarness = Awaited<ReturnType<typeof createDrizzlePostgresTestHarness>>;

export function useDrizzlePostgresTestHarness(options: PostgresTestHarnessOptions = {}) {
  let harness: DrizzlePostgresTestHarness;
  beforeAll(async () => {
    harness = await createDrizzlePostgresTestHarness(options);
  });
  beforeEach(async () => {
    await harness.reset();
  });
  afterAll(async () => {
    await harness?.close();
  });
  return () => harness;
}
