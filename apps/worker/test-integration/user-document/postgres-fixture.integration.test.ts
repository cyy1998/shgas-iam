import { expect, test } from "bun:test";
import { createDrizzlePostgresTestHarness } from "@iam/db/testing";

test("the Worker fixture resets tables outside the Client dependency graph in its own public schema", async () => {
  const pg = await createDrizzlePostgresTestHarness({ client: { max: 4 } });
  try {
    const [schema] = await pg.sql`SELECT current_schema() AS name`;
    expect(schema?.name).toBe("public");
    await pg.sql`CREATE TABLE worker_fixture_probe (id integer)`;
    await pg.sql`INSERT INTO worker_fixture_probe VALUES (1)`;
    await pg.reset();
    const rows = await pg.sql`SELECT id FROM worker_fixture_probe`;
    expect(rows).toHaveLength(0);
  } finally {
    await pg.close();
  }
});
