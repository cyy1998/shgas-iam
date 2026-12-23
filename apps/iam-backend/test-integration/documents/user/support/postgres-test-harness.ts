import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";

export type PostgresTestHarness = Awaited<ReturnType<typeof createPostgresTestHarness>>;

export function createPostgresTestHarness() {
  return createDrizzlePostgresTestHarness({ client: { max: 4, onnotice() {} } });
}
