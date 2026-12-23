import { expect, test } from "bun:test";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { captureRejection } from "@iam/test-support/assertions";
import { createEmptyPostgresTestHarness, createPostgresTestHarness } from "@iam/test-support/postgres-test-harness";
import { migrateThrough, migrationJournal } from "../support/migration-fixture";

test("document cutover rejects incomplete work and preserves drained publications and tombstones", async () => {
  await using resources = new AsyncDisposableStack();
  const { sql, close } = await createEmptyPostgresTestHarness({ client: { max: 1, onnotice: () => {} } });
  resources.defer(close);
  await migrateThrough(sql, "20261216075719_client_sso_secret_dual_slot");
  const before = await migrationJournal(sql);
  const migrate = () => migrateThrough(sql, "20261223075013_document_requested_versions");
  async function expectBlocked() {
    expect(extractPostgresError(await captureRejection(migrate()))).toMatchObject({ code: "P0001" });
    expect(await migrationJournal(sql)).toEqual(before);
  }

  await sql`INSERT INTO "user" (id, username, name, is_delete) VALUES (1, 'live', 'Live', false), (2, 'old', 'Old', true)`;
  await sql`INSERT INTO organization (id, org_code, org_name, org_type, path, level, is_delete)
    VALUES (1, 'HQ', 'Office', '部门', '/1', 1, false), (2, 'OLD', 'Old', '部门', '/2', 1, true)`;
  await sql`INSERT INTO organization_closure (ancestor_id, descendant_id, depth) VALUES (1, 1, 0)`;
  await sql`INSERT INTO user_document (user_id,subject_identifier,schema_version,source_version,published_at,
      search_visible,username,name,user_type,status,public_employments,employment_roles,org_path_codes,role_keys)
    SELECT id,subject_identifier,2,9007199254740993,now(),true,username,name,user_type,status,'[]',
      '{"global":[],"clients":{}}','{}','{}' FROM "user" WHERE id=1`;
  await sql`INSERT INTO user_document (user_id,subject_identifier,schema_version,source_version,published_at,search_visible)
    SELECT id,subject_identifier,2,8,now(),false FROM "user" WHERE id=2`;
  await sql`INSERT INTO organization_document (organization_id,schema_version,source_version,search_visible,
      code,name,type,level,status,is_virtual,is_entity,path,path_codes)
    VALUES (1,2,9,true,'HQ','Office','部门',1,1,false,false,
      '[{"code":"HQ","name":"Office","type":"部门","level":1,"distanceToTarget":0}]','{HQ}')`;
  await sql`INSERT INTO user_document_rebuild_state (user_id, version, status, processed_at)
    SELECT user_id, source_version, 'processed', now() FROM user_document`;
  await sql`INSERT INTO organization_document_rebuild_state (organization_id, version, status, processed_at)
    VALUES (1,9,'processed',now()), (2,10,'processed',now())`;
  await expectBlocked();
  await sql`INSERT INTO organization_document (organization_id,schema_version,source_version,search_visible)
    VALUES (2,2,10,false)`;

  await sql`UPDATE user_document_rebuild_state SET status='failed' WHERE user_id=1`;
  await expectBlocked();
  await sql`UPDATE user_document_rebuild_state SET status='processed', version=version+1 WHERE user_id=1`;
  await expectBlocked();
  await sql`UPDATE user_document_rebuild_state SET version=version-1 WHERE user_id=1`;
  await sql`INSERT INTO organization_document_outbox (id,organization_id,scope) VALUES (gen_random_uuid(),1,'self')`;
  await expectBlocked();
  await sql`UPDATE organization_document_outbox SET status='processed',processed_at=now(),
    rebuild_requests='[{"targetId":1,"version":"10"}]'`;
  await expectBlocked();
  await sql`UPDATE organization_document_outbox SET rebuild_requests='[{"targetId":1,"version":"9223372036854775808"}]'`;
  await expectBlocked();
  await sql`UPDATE organization_document_outbox SET rebuild_requests='[{"targetId":1,"version":"8"},{"targetId":"bad","version":"1"}]'`;
  await expectBlocked();
  await sql`UPDATE organization_document_outbox SET rebuild_requests='[{"targetId":1,"version":"8"}]'`;
  await sql`INSERT INTO user_document_outbox (id,source,status,processed_at)
    VALUES (gen_random_uuid(),'{"change":{"kind":"user","userId":1}}','processed',now())`;
  await expectBlocked();
  await sql`UPDATE user_document_outbox SET rebuild_requests='[{"targetId":1,"version":"9007199254740993"}]'`;

  await sql`UPDATE user_document_outbox SET source='{"change":{"kind":"user"}}'`;
  await expectBlocked();
  await sql`UPDATE user_document_outbox SET source='{"change":{"kind":"user","userId":1}}'`;
  const users = await sql`SELECT * FROM user_document ORDER BY user_id`;
  const organizations = await sql`SELECT * FROM organization_document ORDER BY organization_id`;
  await migrate();
  expect([...(await sql`SELECT * FROM user_document ORDER BY user_id`)]).toEqual(
    users.map((row) => ({ ...row, requested_version: row.source_version, dirty_at: null })),
  );
  expect([...(await sql`SELECT * FROM organization_document ORDER BY organization_id`)]).toEqual(
    organizations.map((row) => ({ ...row, requested_version: row.source_version, dirty_at: null })),
  );
});

test("document constraints distinguish an unpublished target from a dirty or current tombstone", async () => {
  await using resources = new AsyncDisposableStack();
  const { sql, close } = await createPostgresTestHarness();
  resources.defer(close);
  await sql`INSERT INTO user_document (user_id, requested_version, dirty_at, search_visible) VALUES (1, 1, now(), false)`;
  await sql`INSERT INTO organization_document (organization_id, requested_version, dirty_at, search_visible) VALUES (1, 1, now(), false)`;
  for (const statement of [
    "UPDATE user_document SET requested_version=0",
    "UPDATE user_document SET subject_identifier=gen_random_uuid()",
    "UPDATE user_document SET published_at=now()",
    "UPDATE organization_document SET rebuilt_at=now()",
    "UPDATE organization_document SET schema_version=2",
    "UPDATE organization_document SET dirty_at=NULL",
  ]) {
    expect(extractPostgresError(await captureRejection(sql.unsafe(statement)))).toMatchObject({ code: "23514" });
  }
  await sql`UPDATE user_document SET subject_identifier=gen_random_uuid(),schema_version=2,source_version=1,published_at=now(),dirty_at=NULL`;
  await sql`UPDATE organization_document SET schema_version=2,source_version=1,rebuilt_at=now(),dirty_at=NULL`;
  for (const table of ["user_document", "organization_document"]) {
    expect(extractPostgresError(await captureRejection(sql`UPDATE ${sql(table)} SET dirty_at=now()`))).toMatchObject({
      code: "23514",
    });
    await sql`UPDATE ${sql(table)} SET requested_version=2,dirty_at=now()`;
    expect(extractPostgresError(await captureRejection(sql`UPDATE ${sql(table)} SET source_version=3`))).toMatchObject({
      code: "23514",
    });
    await sql`UPDATE ${sql(table)} SET source_version=2,dirty_at=NULL`;
  }
});
