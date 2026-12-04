import { afterAll, beforeAll, beforeEach } from "bun:test";
import { createTestResourceCleanupStack } from "@iam/test-support/external-test-resources";
import { createPostgresTestHarness, type PostgresTestHarnessOptions } from "@iam/test-support/postgres-test-harness";
import { drizzle } from "drizzle-orm/postgres-js";
import { relations } from "./relations";

export * from "./testing/seed.ts";

export async function createDrizzlePostgresTestHarness(options: PostgresTestHarnessOptions = {}) {
  const harness = await createPostgresTestHarness(options);
  const resources = createTestResourceCleanupStack();
  resources.registerCleanup(harness.close);
  try {
    return { ...harness, db: drizzle({ client: harness.sql, relations }) };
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
