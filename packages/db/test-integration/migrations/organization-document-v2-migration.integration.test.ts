import { expect, test } from "bun:test";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractPostgresError } from "@iam/db/postgres-error";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createPostgresTestHarness } from "../support/postgres-harness";

const target = "20261201115741_organization_document_v2";

test("migrates every legacy physical row to an invisible placeholder before enforcing the split layout", async () => {
  const migrations = new URL("../../src/migrations/", import.meta.url);
  const directory = await mkdtemp(join(tmpdir(), "iam-organization-v2-"));
  const harness = await createPostgresTestHarness();
  try {
    const entries = (await readdir(migrations)).filter((name) => /^\d{14}_/u.test(name));
    const copy = async (name: string) =>
      await cp(new URL(name, migrations), join(directory, name), { recursive: true });
    for (const name of entries.filter((name) => name < target)) await copy(name);
    const db = drizzle({ client: harness.sql });
    const options = { migrationsFolder: directory, migrationsSchema: harness.schemaName };
    await migrate(db, options);
    await harness.sql`INSERT INTO organization_document
      (organization_id, document, schema_version, source_version, search_visible)
      VALUES (1, '{"code":"ROOT"}', 1, 7, true), (2, NULL, 1, 9, false), (3, '{"code":"LEGACY"}', 2, 11, true)`;

    await copy(target);
    await migrate(db, options);
    const rows = await harness.sql`SELECT * FROM organization_document ORDER BY organization_id`;
    const empty = {
      schema_version: 1,
      search_visible: false,
      code: null,
      name: null,
      type: null,
      level: null,
      status: null,
      is_virtual: null,
      is_entity: null,
      path: null,
      custom_attributes: null,
      path_codes: null,
    };
    expect([...rows]).toMatchObject([
      { ...empty, organization_id: 1, source_version: "7" },
      { ...empty, organization_id: 2, source_version: "9" },
      { ...empty, organization_id: 3, source_version: "11" },
    ]);
    expect(rows[0]).not.toHaveProperty("document");

    const longCode = Array.from({ length: 85 }, (_, i) =>
      new Bun.CryptoHasher("sha256").update(String(i)).digest("base64"),
    )
      .join("")
      .slice(0, 2692);
    await harness.sql`INSERT INTO organization (id, org_code, org_name, path, level, org_type)
      VALUES (4, ${longCode}, 'Long code', '/4', 1, '部门')`;
    await harness.sql`INSERT INTO organization_document
      (organization_id, schema_version, source_version, search_visible, code, name, type, level, status,
        is_virtual, is_entity, path, path_codes, custom_attributes)
      VALUES (4, 2, 1, true, ${longCode}, 'Long code', '部门', 1, 1, false, true,
        jsonb_build_array(jsonb_build_object('code', ${longCode}::text)), ARRAY[${longCode}::text],
        '{"flag":false,"count":0,"values":[]}')`;
    const [live] =
      await harness.sql`SELECT code, custom_attributes FROM organization_document WHERE organization_id = 4`;
    expect(live).toEqual({ code: longCode, custom_attributes: { flag: false, count: 0, values: [] } });

    for (const statement of [
      "UPDATE organization_document SET code = NULL WHERE organization_id = 4",
      "UPDATE organization_document SET path = NULL WHERE organization_id = 4",
      "UPDATE organization_document SET path = 'null' WHERE organization_id = 4",
      "UPDATE organization_document SET path = '[]' WHERE organization_id = 4",
      "UPDATE organization_document SET path_codes = NULL WHERE organization_id = 4",
      "UPDATE organization_document SET search_visible = false WHERE organization_id = 4",
      "UPDATE organization_document SET custom_attributes = '{}' WHERE organization_id = 4",
      "UPDATE organization_document SET custom_attributes = 'null' WHERE organization_id = 4",
    ]) {
      const error = await harness.sql.unsafe(statement).catch((error: unknown) => error);
      expect(extractPostgresError(error)?.code).toBe("23514");
    }
  } finally {
    await harness.close();
    await rm(directory, { recursive: true });
  }
});
