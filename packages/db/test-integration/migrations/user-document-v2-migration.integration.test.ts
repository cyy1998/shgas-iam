import { expect, test } from "bun:test";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractPostgresError } from "@iam/db/postgres-error";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createPostgresTestHarness } from "../support/postgres-harness";

const target = "20261201123353_user_document_v2";

test("migrates every legacy physical row to an invisible placeholder before enforcing the split layout", async () => {
  const migrations = new URL("../../src/migrations/", import.meta.url);
  const directory = await mkdtemp(join(tmpdir(), "iam-user-v2-"));
  const harness = await createPostgresTestHarness();
  try {
    const entries = (await readdir(migrations)).filter((name) => /^\d{14}_/u.test(name));
    const copy = async (name: string) =>
      await cp(new URL(name, migrations), join(directory, name), { recursive: true });
    for (const name of entries.filter((name) => name < target)) await copy(name);
    const db = drizzle({ client: harness.sql });
    const options = { migrationsFolder: directory, migrationsSchema: harness.schemaName };
    await migrate(db, options);
    const liveSubject = "11111111-1111-4111-8111-111111111111";
    const tombstoneSubject = "22222222-2222-4222-8222-222222222222";
    const mislabeledSubject = "33333333-3333-4333-8333-333333333333";
    await harness.sql`INSERT INTO user_document
      (user_id, subject_identifier, document, schema_version, source_version, published_at)
      VALUES (1, ${liveSubject}, '{"username":"live"}', 1, 7, now()),
        (2, ${tombstoneSubject}, NULL, 1, 9, now()),
        (3, ${mislabeledSubject}, '{"username":"legacy"}', 2, 11, now())`;
    await copy(target);
    await migrate(db, options);

    const rows = await harness.sql`SELECT * FROM user_document ORDER BY user_id`;
    const empty = {
      schema_version: 1,
      search_visible: false,
      username: null,
      name: null,
      mobile: null,
      wx_id: null,
      user_type: null,
      status: null,
      custom_attributes: null,
      public_employments: null,
      employment_roles: null,
      responsibility_target_org_attrs: null,
      org_path_codes: null,
      role_keys: null,
    };
    expect([...rows]).toMatchObject([
      { ...empty, user_id: 1, subject_identifier: liveSubject, source_version: "7" },
      { ...empty, user_id: 2, subject_identifier: tombstoneSubject, source_version: "9" },
      { ...empty, user_id: 3, subject_identifier: mislabeledSubject, source_version: "11" },
    ]);
    expect(rows[0]).not.toHaveProperty("document");

    await harness.sql`UPDATE user_document SET schema_version = 2, search_visible = true,
      username = 'live', name = 'Live', user_type = '正式', status = 1,
      public_employments = '[{}]', employment_roles = '{"global":[[]],"clients":{}}',
      org_path_codes = '{}', role_keys = '{}', custom_attributes = '{"flag":false,"count":0,"values":[]}'
      WHERE user_id = 1`;
    for (const statement of [
      "UPDATE user_document SET employment_roles = '{}' WHERE user_id = 1",
      `UPDATE user_document SET employment_roles = '{"global":[[]]}' WHERE user_id = 1`,
      `UPDATE user_document SET employment_roles = '{"clients":{}}' WHERE user_id = 1`,
      `UPDATE user_document SET employment_roles = '{"global":[],"clients":{}}' WHERE user_id = 1`,
      `UPDATE user_document SET employment_roles = '{"global":null,"clients":{}}' WHERE user_id = 1`,
      "UPDATE user_document SET custom_attributes = '{}' WHERE user_id = 1",
      "UPDATE user_document SET custom_attributes = 'null' WHERE user_id = 1",
      "UPDATE user_document SET search_visible = false WHERE user_id = 1",
      "UPDATE user_document SET username = 'residual' WHERE user_id = 2",
      "UPDATE user_document SET responsibility_target_org_attrs = '[]' WHERE user_id = 1",
    ]) {
      const error = await harness.sql.unsafe(statement).catch((error: unknown) => error);
      expect(extractPostgresError(error)?.code).toBe("23514");
    }
  } finally {
    await harness.close();
    await rm(directory, { recursive: true });
  }
});
