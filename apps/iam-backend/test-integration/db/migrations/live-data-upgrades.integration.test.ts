import { afterEach, beforeEach, expect, test } from "bun:test";
import { runDatabaseMigrations } from "@backend/platform/db/migrate";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import {
  type StoredClientSsoSecretSlot,
  verifyClientSsoSecretSlots,
} from "@backend/platform/runtime/client-sso-secret";
import { ClientSsoConfigSchema, EmploymentStatus, UserStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { createEmptyPostgresTestHarness, type PostgresTestHarness } from "@iam/test-support/postgres-test-harness";
import { migrateThrough, migrationJournal, withMigrationPrefix } from "../support/migration-fixture";

const beforeEmploymentDates = "20261110135337_role_inclusion";
const beforeRegisteredIdentifiers = "20261113091724_client_admission";
const dualSlot = "20261216075719_client_sso_secret_dual_slot";
const beforeDocumentV2 = "20261122134251_directory_custom_attribute_publication";
const baseline95dc4871 = "20261021120501_retire_privilege";

let harness: PostgresTestHarness;
beforeEach(async () => {
  harness = await createEmptyPostgresTestHarness({ client: { max: 1, onnotice: () => {} } });
});
afterEach(async () => {
  await harness?.close();
});

test("directory codes become reusable without rewriting existing deleted rows", async () => {
  const { sql } = harness;
  await migrateThrough(sql, "20261223081157_document_dirty_indexes");
  await sql`ALTER TABLE position RENAME CONSTRAINT position_post_code_key TO position_post_code_unique`;
  await sql`INSERT INTO organization (org_code, org_name, path, level, org_type, is_delete)
    VALUES ('HQ', 'Original', '/1', 1, '分公司', true)`;
  await sql`INSERT INTO position (post_code, post_name, is_delete) VALUES ('DEV', 'Original', true)`;
  await sql`INSERT INTO role (role_code, role_name, role_type, is_delete) VALUES ('global:dev', 'Original', 'global', true)`;
  const history = async () => [
    ...(await sql`SELECT * FROM organization WHERE is_delete`),
    ...(await sql`SELECT * FROM position WHERE is_delete`),
    ...(await sql`SELECT * FROM role WHERE is_delete`),
  ];
  const before = await history();

  await migrateThrough(sql, "20261224001609_directory_code_reuse");
  await sql`INSERT INTO organization (org_code, org_name, path, level, org_type)
    VALUES ('HQ', 'New', '/2', 1, '分公司')`;
  await sql`INSERT INTO position (post_code, post_name) VALUES ('DEV', 'New')`;
  await sql`INSERT INTO role (role_code, role_name, role_type) VALUES ('global:dev', 'New', 'global')`;
  expect(await history()).toEqual(before);
});

test("SSO foundations preserve legacy clients and sessions and enforce the new contract", async () => {
  const { sql } = harness;
  await migrateThrough(sql, "20261214152611_add_session_fk_and_expiry_indexes");
  const basic = "client_secret_basic";
  const post = "client_secret_post";
  const oidc = {
    protocol: "oidc",
    redirectUris: ["https://rp.example/callback"],
    postLogoutRedirectUris: [],
    allowedScopes: ["openid"],
  };
  const legacy = { ...oidc, clientType: "confidential", tokenEndpointAuthMethod: post };
  await sql`INSERT INTO client (client_code, client_name, client_secret, ext_attributes, sso_enabled, sso_config)
    VALUES ('rp', 'RP', 'fixture', '{}', true, ${JSON.stringify(legacy)}::text::jsonb)`;
  await sql`INSERT INTO "user" (username, name) VALUES ('test', 'Test')`;
  await sql`INSERT INTO user_session (id, token_digest, user_id, access_version, auth_time, amr, expires_at)
    SELECT gen_random_uuid(), sha256('session'), id, access_version, now(), '{pwd}', now() + interval '1 hour' FROM "user"`;

  await migrateThrough(sql, "20261216050007_sso_saas_contract_foundations");
  expect([...(await sql`SELECT sso_config FROM client`)]).toEqual([{ sso_config: legacy }]);
  expect([...(await sql`SELECT sid_seed FROM user_session`)]).toEqual([{ sid_seed: null }]);

  function save(clientType: string, tokenEndpointAuthMethods: unknown, tokenEndpointAuthMethod?: string) {
    const config = { ...oidc, clientType, tokenEndpointAuthMethods, tokenEndpointAuthMethod };
    return sql`UPDATE client SET sso_config = ${JSON.stringify(config)}::text::jsonb RETURNING sso_config`;
  }
  await save("public", ["none"]);
  for (const methods of [[basic], [post], [basic, post], [post, basic]]) {
    const [row] = await save("confidential", methods);
    expect(row?.sso_config.tokenEndpointAuthMethods).toEqual(methods);
  }
  for (const [type, methods, method] of [
    ["public", ["none"], "none"],
    ["public", [basic]],
    ["public", ["none", post]],
    ["public", ["none", "none"]],
    ["confidential", [basic], post],
    ["confidential", []],
    ["confidential", null],
    ["confidential", basic],
    ["confidential", [null]],
    ["confidential", [[basic]]],
    ["confidential", ["none"]],
    ["confidential", [basic, "none"]],
    ["confidential", ["unknown"]],
    ["confidential", [basic, basic]],
    ["confidential", [post, post]],
    ["confidential", [basic, post, basic]],
  ] as const) {
    const error = await captureRejection(save(type, methods, method));
    expect(extractPostgresError(error)).toEqual({ code: "23514", constraint: "client_sso_config_check" });
  }

  await sql`INSERT INTO protocol_transient_state (kind, handle_digest, browser_digest, payload, expires_at)
    VALUES ('sso_trusted_resume', sha256('handle'), sha256('browser'), '{}', now() + interval '1 minute')`;
  await sql`UPDATE user_session SET sid_seed = sha256('seed')`;
  for (const length of [31, 33]) {
    const error = await captureRejection(sql`UPDATE user_session SET sid_seed = repeat('x', ${length})::bytea`);
    expect(extractPostgresError(error)).toEqual({ code: "23514", constraint: "user_session_sid_seed_length_check" });
  }
});

test("custom attribute migration preserves root and explicit selections and backfills eligible clients once", async () => {
  const { sql } = harness;
  await migrateThrough(sql, "20261211074207_client_sso_refresh_token");
  const custom = {
    protocol: "custom-sso",
    callbackEndpoints: ["https://app.example/callback"],
    validRedirectUrls: ["https://app.example/*"],
    subjectClaims: ["subjectIdentifier", "profile:employments"],
  };
  const oidc = {
    protocol: "oidc",
    clientType: "public",
    redirectUris: ["https://rp.example/callback"],
    postLogoutRedirectUris: [],
    allowedScopes: ["openid", "profile", "phone"],
  };
  const customWithAttributes = { ...custom, subjectClaims: [...custom.subjectClaims, "profile:custom_attributes"] };
  const oidcWithAttributes = { ...oidc, allowedScopes: [...oidc.allowedScopes, "iam:custom_attributes"] };
  const withoutProfile = { ...oidc, allowedScopes: ["openid", "iam:employments"] };
  const configs = { iam: custom, business: custom, customWithAttributes, rp: oidc, oidcWithAttributes, withoutProfile };
  for (const [code, config] of Object.entries(configs)) {
    await sql`INSERT INTO client (client_code, client_name, client_secret, ext_attributes, sso_enabled, sso_config)
      VALUES (${code}, ${code}, 'internal-fixture', '{}', true, ${JSON.stringify(config)}::text::jsonb)`;
  }

  await migrateThrough(sql, "20261214095017_custom_attribute_claims");

  const rows = await sql`SELECT client_code, sso_config FROM client`;
  expect(Object.fromEntries(rows.map(({ client_code, sso_config }) => [client_code, sso_config]))).toEqual({
    ...configs,
    business: customWithAttributes,
    rp: oidcWithAttributes,
  });
});

test("OIDC compatibility migration preserves existing rows and checks optional settings", async () => {
  const { sql } = harness;
  const migration = "20261208084217_oidc_client_compatibility";
  await migrateThrough(sql, "20261207141842_configurable_organization_responsibility_types");
  const oidc = {
    protocol: "oidc",
    redirectUris: ["https://rp.example/callback"],
    postLogoutRedirectUris: [],
    allowedScopes: ["openid"],
  };
  for (const type of ["public", "confidential"]) {
    await sql`INSERT INTO client (client_code, client_name, client_secret, ext_attributes, sso_enabled, sso_config)
      VALUES (${type}, ${type}, 'internal-fixture', '{}', true, ${JSON.stringify({ ...oidc, clientType: type })}::text::jsonb)`;
  }
  await sql`UPDATE client SET sso_secret = 'sso-fixture', sso_credential_id = gen_random_uuid(), sso_secret_updated_at = now()
    WHERE client_code = 'confidential'`;
  const readClients = async () => [...(await sql`SELECT * FROM client ORDER BY client_code`)];
  const before = await readClients();
  const journal = await migrationJournal(sql);
  await migrateThrough(sql, migration);
  expect(await readClients()).toEqual(before);
  expect((await migrationJournal(sql)).slice(journal.length).map(({ name }) => name)).toEqual([migration]);

  function saveSettings(clientType: string, patch: Record<string, unknown>) {
    return sql`UPDATE client SET sso_config = ${JSON.stringify({ ...oidc, clientType, ...patch })}::text::jsonb
      WHERE client_code = ${clientType} RETURNING sso_config`;
  }
  const publicSettings = { tokenEndpointAuthMethod: "none", pkceRequired: true, redirectUris: ["com.example.app:/cb"] };
  const confidentialSettings = { tokenEndpointAuthMethod: "client_secret_post", pkceRequired: false };
  expect([...(await saveSettings("public", publicSettings))]).toMatchObject([{ sso_config: publicSettings }]);
  expect([...(await saveSettings("confidential", confidentialSettings))]).toMatchObject([
    { sso_config: confidentialSettings },
  ]);
  for (const [clientType, patch] of [
    ["public", { tokenEndpointAuthMethod: "client_secret_basic" }],
    ["public", { tokenEndpointAuthMethod: "client_secret_post" }],
    ["public", { pkceRequired: false }],
    ["confidential", { tokenEndpointAuthMethod: "none" }],
    ["confidential", { tokenEndpointAuthMethod: null }],
    ["confidential", { pkceRequired: "false" }],
    ["confidential", { pkceRequired: null }],
  ] as const) {
    const failure = await captureRejection(saveSettings(clientType, patch));
    expect(extractPostgresError(failure)).toEqual({ code: "23514", constraint: "client_sso_config_check" });
  }
});

function registeredValues() {
  return harness.sql`
    SELECT username, mobile_phone AS mobile, "wxId", is_delete FROM "user" ORDER BY id
  `;
}

function pendingUserChanges() {
  return harness.sql`SELECT source FROM user_document_outbox ORDER BY source->'change'->>'userId'`;
}

test("identifier normalization rolls back either conflict, then preserves tombstones and queues only changed users", async () => {
  await migrateThrough(harness.sql, beforeRegisteredIdentifiers);
  const mobile = "\t12345678\u00a0";
  const wxId = "\u3000Member-A\ufeff";
  await harness.sql`
    INSERT INTO "user" (id, username, "name", mobile_phone, "wxId", status, is_delete)
    VALUES
      (1, 'owner', 'Owner', ${mobile}, ${wxId}, ${UserStatus.Disable}, false),
      (2, 'blank', 'Blank', ${"\t"}, ${" \u3000"}, ${UserStatus.Enable}, false),
      (3, 'missing', 'Missing', NULL, NULL, ${UserStatus.Enable}, false),
      (4, 'deleted', 'Deleted', ${mobile}, ${wxId}, ${UserStatus.Disable}, true),
      (5, 'case', 'Case', NULL, 'member-a', ${UserStatus.Enable}, false),
      (6, 'candidate', 'Candidate', '12345678', 'Member-A', ${UserStatus.Enable}, false)
  `;

  const journal = await migrationJournal(harness.sql);
  for (const constraint of ["user_mobile_phone_non_deleted_idx", "user_wx_id_non_deleted_idx"]) {
    const originalValues = await registeredValues();
    const failure = await captureRejection(migrateThrough(harness.sql));
    expect(extractPostgresError(failure)).toEqual({ code: "23505", constraint });
    expect([...(await registeredValues())]).toEqual([...originalValues]);
    expect([...(await pendingUserChanges())]).toEqual([]);
    expect(await migrationJournal(harness.sql)).toEqual(journal);
    const indexes = await harness.sql`
      SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()
        AND indexname IN ('user_mobile_phone_non_deleted_idx', 'user_wx_id_non_deleted_idx')
    `;
    expect([...indexes]).toEqual([]);

    if (constraint === "user_mobile_phone_non_deleted_idx") {
      await harness.sql`UPDATE "user" SET mobile_phone = '12345679' WHERE id = 6`;
    } else {
      await harness.sql`UPDATE "user" SET "wxId" = 'Candidate' WHERE id = 6`;
    }
  }

  await migrateThrough(harness.sql, "20261114121721_user_registered_identifiers");

  expect([...(await registeredValues())]).toEqual([
    { username: "owner", mobile: "12345678", wxId: "Member-A", is_delete: false },
    { username: "blank", mobile: null, wxId: null, is_delete: false },
    { username: "missing", mobile: null, wxId: null, is_delete: false },
    { username: "deleted", mobile, wxId, is_delete: true },
    { username: "case", mobile: null, wxId: "member-a", is_delete: false },
    { username: "candidate", mobile: "12345679", wxId: "Candidate", is_delete: false },
  ]);
  expect([...(await pendingUserChanges())]).toEqual([
    { source: { change: { kind: "user", userId: 1 } } },
    { source: { change: { kind: "user", userId: 2 } } },
  ]);
});

function employmentDates() {
  return harness.sql`
    SELECT id, start_time::text, end_time::text, status, is_primary, is_delete
    FROM employment ORDER BY id
  `;
}

function employmentDateColumns() {
  return harness.sql`
    SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'employment'
      AND column_name IN ('start_time', 'end_time') ORDER BY column_name
  `;
}

test.each(["America/Los_Angeles", "Pacific/Auckland"])(
  "the formal upgrade preserves Beijing dates, status, history and references with session timezone %s",
  async (zone) => {
    await migrateThrough(harness.sql, beforeEmploymentDates);
    await harness.sql`SELECT set_config('TimeZone', ${zone}, false)`;
    const { Enable, Pause, Disable } = EmploymentStatus;
    await harness.sql`
      INSERT INTO employment (id, user_id, dept_id, pos_id, start_time, end_time, status, is_primary, is_delete)
      VALUES
        (1, 101, 20, 30, '2026-11-13 01:00:00', '2026-11-13 09:00:00', ${Disable}, false, false),
        (2, 102, 20, 30, '2026-11-12 23:00:00', '2026-11-14 16:00:00', ${Pause}, true, false),
        (3, 103, 20, 30, '2026-11-12 16:00:00', '2026-11-12 16:00:00', ${Disable}, false, false),
        (4, 104, 20, 30, '2026-11-12 17:00:00', '2026-11-12 17:00:00', ${Disable}, false, false),
        (5, 105, 20, 30, '2026-11-13 16:00:00', NULL, ${Enable}, true, false),
        (6, 106, 20, 30, '2026-11-13 15:59:59', NULL, ${Enable}, false, true),
        (7, 107, 20, 30, '2026-11-12 17:00:00', '2026-11-14 16:00:00.001', ${Disable}, false, false)
    `;
    await harness.sql`
      INSERT INTO role_assignment (role_id, target_type, target_id, include_descendants)
      VALUES (41, 'employment', 1, false)
    `;
    const assignments = await harness.sql`SELECT * FROM role_assignment ORDER BY id`;
    const before = await migrationJournal(harness.sql);

    await migrateThrough(harness.sql);

    const converted = await employmentDates();
    const applied = await migrationJournal(harness.sql);
    const assignmentHistory = await harness.sql`SELECT * FROM role_assignment ORDER BY id`;
    expect([...converted]).toEqual([
      { id: 1, start_time: "2026-11-13", end_time: "2026-11-14", status: Disable, is_primary: false, is_delete: false },
      { id: 2, start_time: "2026-11-13", end_time: "2026-11-15", status: Pause, is_primary: true, is_delete: false },
      { id: 3, start_time: "2026-11-13", end_time: "2026-11-14", status: Disable, is_primary: false, is_delete: false },
      { id: 4, start_time: "2026-11-13", end_time: "2026-11-14", status: Disable, is_primary: false, is_delete: false },
      { id: 5, start_time: "2026-11-14", end_time: null, status: Enable, is_primary: true, is_delete: false },
      { id: 6, start_time: "2026-11-13", end_time: null, status: Enable, is_primary: false, is_delete: true },
      { id: 7, start_time: "2026-11-13", end_time: "2026-11-16", status: Disable, is_primary: false, is_delete: false },
    ]);
    expect([...assignmentHistory]).toEqual([...assignments]);
    expect([...applied].slice(0, before.length)).toEqual([...before]);
    expect(applied.length).toBeGreaterThan(before.length);
  },
);

test("employment upgrades retain the source rows and journal when legacy periods or open relationships conflict", async () => {
  await migrateThrough(harness.sql, beforeEmploymentDates);
  await harness.sql`
    INSERT INTO employment (id, user_id, dept_id, pos_id, start_time, end_time)
    VALUES (42, 1, 2, 3, '2026-11-13 09:01:00', '2026-11-13 09:00:00')
  `;
  const legacyRows = await employmentDates();
  const legacyJournal = await migrationJournal(harness.sql);
  const invalidDates = await captureRejection(migrateThrough(harness.sql));
  expect(extractPostgresError(invalidDates)?.code).toBe("23514");
  expect(invalidDates).toMatchObject({ cause: { message: expect.stringContaining("42") } });
  const columns = await employmentDateColumns();
  expect(columns.map((row) => row.data_type)).toEqual(["timestamp without time zone", "timestamp without time zone"]);
  expect([...(await employmentDates())]).toEqual([...legacyRows]);
  expect(await migrationJournal(harness.sql)).toEqual(legacyJournal);

  await harness.sql`UPDATE employment SET end_time = NULL WHERE id = 42`;
  await migrateThrough(harness.sql, "20261113043436_employment_dates");
  await harness.sql`
    INSERT INTO employment (id, user_id, dept_id, pos_id, start_time, status)
    VALUES
      (51, 10, 20, 30, NULL, ${EmploymentStatus.Enable}),
      (52, 10, 20, 30, NULL, ${EmploymentStatus.Pause}),
      (53, 11, 20, 30, NULL, ${EmploymentStatus.Pause}),
      (54, 11, 20, 30, NULL, ${EmploymentStatus.Pause})
  `;
  const dateRows = await employmentDates();
  const dateJournal = await migrationJournal(harness.sql);
  const duplicate = await captureRejection(migrateThrough(harness.sql));
  expect(extractPostgresError(duplicate)?.code).toBe("23505");
  expect(duplicate).toMatchObject({ cause: { message: expect.stringContaining("51, 52; 53, 54") } });
  expect([...(await employmentDates())]).toEqual([...dateRows]);
  expect(await migrationJournal(harness.sql)).toEqual(dateJournal);
  const index = await harness.sql`
    SELECT indexdef FROM pg_indexes
    WHERE schemaname = current_schema() AND indexname = 'employment_active_relationship_unique_idx'
  `;
  expect(index[0]?.indexdef).toContain("(status = 1)");
});

test("both December Document v2 migrations rewrite every legacy physical row as an invisible placeholder", async () => {
  await migrateThrough(harness.sql, beforeDocumentV2);
  await harness.sql`INSERT INTO organization_document
      (organization_id, document, schema_version, source_version, search_visible)
      VALUES (1, '{"code":"ROOT"}', 1, 7, true), (2, NULL, 1, 9, false), (3, '{"code":"LEGACY"}', 2, 11, true)`;
  const liveSubject = "11111111-1111-4111-8111-111111111111";
  const tombstoneSubject = "22222222-2222-4222-8222-222222222222";
  const mislabeledSubject = "33333333-3333-4333-8333-333333333333";
  await harness.sql`INSERT INTO user_document
      (user_id, subject_identifier, document, schema_version, source_version, published_at)
      VALUES (1, ${liveSubject}, '{"username":"live"}', 1, 7, now()),
        (2, ${tombstoneSubject}, NULL, 1, 9, now()),
        (3, ${mislabeledSubject}, '{"username":"legacy"}', 2, 11, now())`;

  const organizationPublications = () =>
    harness.sql`SELECT organization_id, source_version, rebuilt_at, xmin::text AS row_transaction FROM organization_document ORDER BY organization_id`;
  const userPublications = () =>
    harness.sql`SELECT user_id, subject_identifier, source_version, published_at, xmin::text AS row_transaction FROM user_document ORDER BY user_id`;
  const organizationsBefore = await organizationPublications();
  const usersBefore = await userPublications();

  await migrateThrough(harness.sql, "20261201123353_user_document_v2");

  expect([...(await organizationPublications())]).toEqual(
    organizationsBefore.map(({ row_transaction, ...row }) => ({
      ...row,
      row_transaction: expect.not.stringMatching(new RegExp(`^${row_transaction}$`)),
    })),
  );
  expect([...(await userPublications())]).toEqual(
    usersBefore.map(({ row_transaction, ...row }) => ({
      ...row,
      row_transaction: expect.not.stringMatching(new RegExp(`^${row_transaction}$`)),
    })),
  );

  const organizationRows = await harness.sql`SELECT * FROM organization_document ORDER BY organization_id`;
  const emptyOrganization = {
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
  expect([...organizationRows]).toMatchObject([
    { ...emptyOrganization, organization_id: 1, source_version: "7" },
    { ...emptyOrganization, organization_id: 2, source_version: "9" },
    { ...emptyOrganization, organization_id: 3, source_version: "11" },
  ]);
  expect(organizationRows[0]).not.toHaveProperty("document");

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
  const [live] = await harness.sql`SELECT code, custom_attributes FROM organization_document WHERE organization_id = 4`;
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
    const error = await captureRejection(harness.sql.unsafe(statement));
    expect(extractPostgresError(error)?.code).toBe("23514");
  }

  const userRows = await harness.sql`SELECT * FROM user_document ORDER BY user_id`;
  const emptyUser = {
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
  expect([...userRows]).toMatchObject([
    { ...emptyUser, user_id: 1, subject_identifier: liveSubject, source_version: "7" },
    { ...emptyUser, user_id: 2, subject_identifier: tombstoneSubject, source_version: "9" },
    { ...emptyUser, user_id: 3, subject_identifier: mislabeledSubject, source_version: "11" },
  ]);
  expect(userRows[0]).not.toHaveProperty("document");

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
    const error = await captureRejection(harness.sql.unsafe(statement));
    expect(extractPostgresError(error)?.code).toBe("23514");
  }
});

test("the fixed 95dc4871 inventory preserves sources and receipts and blocks cutover while work is in flight", async () => {
  await migrateThrough(harness.sql, baseline95dc4871);
  await harness.sql`INSERT INTO "user"(id,subject_identifier,username,name,password,status,is_delete)
    VALUES(1,'10000000-0000-4000-8000-000000000001','enabled','Enabled','credential-unchanged',${UserStatus.Enable},FALSE),
    (2,'10000000-0000-4000-8000-000000000002','paused','Paused','credential-unchanged',${UserStatus.Pause},FALSE),
    (3,'10000000-0000-4000-8000-000000000003','disabled','Disabled','credential-unchanged',${UserStatus.Disable},FALSE),
    (4,'10000000-0000-4000-8000-000000000004','deleted','Deleted','credential-unchanged',${UserStatus.Disable},TRUE)`;
  await harness.sql`INSERT INTO user_profile(user_id,subject_identifier,username,name,status,profile_schema_version,source_dirty_version,detail,search_doc,subject_facts)
    SELECT id,subject_identifier,username,name,status,4,7,'{}','{}','{}' FROM "user"`;
  await harness.sql`INSERT INTO user_profile_dirty(user_id,dirty_version,status,processed_at)
    SELECT id,7,'processed','2026-10-25' FROM "user" WHERE id <> 2`;
  await harness.sql`INSERT INTO user_profile_dirty(user_id,dirty_version,status,processing_started_at)
    VALUES (2,8,'processing','2026-10-25')`;
  await harness.sql`INSERT INTO organization(id,org_code,org_name,path,level,org_type) VALUES (1,'ROOT','Root','/1',1,'部门'), (2,'OTHER','Other','/2',1,'部门')`;
  await harness.sql`INSERT INTO organization_search_dirty (organization_id,version,status,processing_token,processing_started_at)
    VALUES (2,8,'processing','00000000-0000-4000-8000-000000000002','2026-10-25')`;
  await harness.sql`INSERT INTO organization_search_change (id,organization_id,scope,status,processing_token,processing_started_at)
    VALUES ('00000000-0000-4000-8000-000000000003',2,'self','processing','00000000-0000-4000-8000-000000000004','2026-10-25')`;
  await harness.sql`INSERT INTO organization_search_dirty(organization_id,version,status,processed_at) VALUES(1,9,'processed','2026-10-25')`;
  await harness.sql`INSERT INTO organization_search_change(id,organization_id,scope,status,processed_at,rebuild_requests)
    VALUES('10000000-0000-4000-8000-000000000005',1,'self','processed','2026-10-25','[{"organizationId":1,"version":"9"}]')`;
  await harness.sql`INSERT INTO client (id,client_code,client_name,client_secret,ext_attributes,sso_enabled,sso_config,sso_secret,sso_credential_id,sso_secret_updated_at)
    VALUES (10,'portal','Portal','historical-internal-credential','{"retained":true}',true,
      '{"protocol":"oidc","clientType":"confidential","redirectUris":["https://rp.example/callback"],"postLogoutRedirectUris":[],"allowedScopes":["openid"]}',
      'historical-sso-credential','20000000-0000-4000-8000-000000000001','2026-10-20T00:00:00Z')`;
  await harness.sql`INSERT INTO role (id,role_code,role_name,client_id) VALUES (20,'portal:reader','Reader',10)`;
  await harness.sql`INSERT INTO role_assignment (role_id,target_type,target_id,include_descendants)
    VALUES (20,'organization',1,true)`;
  const users = await harness.sql`SELECT * FROM "user" ORDER BY id`;
  const clients = await harness.sql`SELECT * FROM client`;
  const assignments = await harness.sql`SELECT * FROM role_assignment`;
  const organizations = await harness.sql`SELECT * FROM organization ORDER BY id`;
  const journal = await migrationJournal(harness.sql);
  await migrateThrough(harness.sql, beforeDualSlot);
  const usersAfter = await harness.sql`SELECT * FROM "user" ORDER BY id`;
  const organizationsAfter = await harness.sql`SELECT * FROM organization ORDER BY id`;
  const journalAfter = await migrationJournal(harness.sql);
  const states =
    await harness.sql`SELECT user_id,version,status,processing_token FROM user_document_rebuild_state ORDER BY user_id`;
  const organizationState =
    await harness.sql`SELECT organization_id,version,status,processing_token FROM organization_document_rebuild_state ORDER BY organization_id`;
  const receipt =
    await harness.sql`SELECT rebuild_requests,status,processing_token FROM organization_document_outbox ORDER BY organization_id`;
  const documents = await harness.sql`SELECT * FROM user_document`;
  expect([...usersAfter]).toStrictEqual(users.map((user) => ({ ...user, custom_attributes: {}, access_version: "1" })));
  expect([...organizationsAfter]).toStrictEqual(
    organizations.map((organization) => ({ ...organization, custom_attributes: {} })),
  );
  expect([...(await harness.sql`SELECT * FROM client`)]).toEqual(
    clients.map((client) => ({ ...client, admission_enabled: false, admission_filter: null })),
  );
  expect([...(await harness.sql`SELECT * FROM role_assignment`)]).toEqual([...assignments]);
  expect([...(await harness.sql`SELECT role_code, role_type, role_kind, client_id FROM role`)]).toEqual([
    { role_code: "portal:reader", role_type: "client", role_kind: "basic", client_id: 10 },
  ]);
  expect(journalAfter.slice(0, journal.length)).toEqual(journal);
  expect([...states]).toEqual(
    [1, 2, 3, 4].map((userId) => ({
      user_id: userId,
      version: userId === 2 ? "8" : "7",
      status: userId === 2 ? "processing" : "processed",
      processing_token: userId === 2 ? expect.any(String) : null,
    })),
  );
  expect([...organizationState]).toEqual([
    { organization_id: 1, version: "9", status: "processed", processing_token: null },
    {
      organization_id: 2,
      version: "8",
      status: "processing",
      processing_token: "00000000-0000-4000-8000-000000000002",
    },
  ]);
  expect([...receipt]).toEqual([
    { rebuild_requests: [{ targetId: 1, version: "9" }], status: "processed", processing_token: null },
    { rebuild_requests: [], status: "processing", processing_token: "00000000-0000-4000-8000-000000000004" },
  ]);
  expect([...documents]).toEqual([]);
  await assertDualSlotUpgrade();
  const latest = await migrationJournal(harness.sql);
  const failure = await captureRejection(migrateThrough(harness.sql));
  expect(extractPostgresError(failure)).toMatchObject({ code: "P0001" });
  expect(await migrationJournal(harness.sql)).toEqual(latest);
  expect([
    ...(await harness.sql`SELECT user_id,version,status,processing_token FROM user_document_rebuild_state ORDER BY user_id`),
  ]).toEqual([...states]);
});

const beforeDualSlot = "20261216074222_oidc_backchannel_logout_foundations";
const peppers = { peppers: new Map([["v2", Buffer.alloc(32, 0xab)]]), activeKeyVersion: "v2" };

function migrateDualSlot(config?: typeof peppers) {
  return withMigrationPrefix(dualSlot, (migrationsFolder) =>
    runDatabaseMigrations(
      { databaseUrl: harness.databaseUrl, migrationsFolder, clientSsoSecretPeppers: config },
      async () => {},
    ),
  );
}

async function assertDualSlotUpgrade() {
  const legacy =
    await harness.sql`SELECT client_code, sso_secret, sso_credential_id, sso_secret_updated_at::text AS created
    FROM client WHERE sso_secret IS NOT NULL ORDER BY client_code`;
  expect(legacy.length).toBeGreaterThan(0);
  await migrateDualSlot(peppers);
  const columns =
    await harness.sql`select column_name from information_schema.columns where table_schema=current_schema() and table_name='client'
    and column_name in ('sso_secret','sso_credential_id','sso_secret_updated_at')`;
  expect([...columns]).toEqual([]);
  const slots = await harness.sql<(StoredClientSsoSecretSlot & { code: string })[]>`
    SELECT client_code AS code, credential_id AS "credentialId", slot, digest, pepper_version AS "pepperVersion",
      created_at::text AS "createdAt", expires_at AS "expiresAt", revoked_at AS "revokedAt", last_used_at AS "lastUsedAt"
    FROM client_sso_secret ORDER BY client_code`;
  expect(slots).toHaveLength(legacy.length);
  for (const [index, row] of legacy.entries()) {
    const slot = slots[index];
    if (!slot) throw new Error("Missing current credential");
    expect(slot).toMatchObject({
      code: row.client_code,
      credentialId: row.sso_credential_id,
      slot: "current",
      pepperVersion: "v2",
      createdAt: row.created,
      expiresAt: null,
      revokedAt: null,
      lastUsedAt: null,
    });
    expect(verifyClientSsoSecretSlots(peppers, row.client_code, row.sso_secret, [slot])).toBe(slot);
    expect(verifyClientSsoSecretSlots(peppers, row.client_code, "wrong", [slot])).toBeNull();
  }
}

test("dual-slot upgrade refuses to drop unconverted secrets and never restores removed credentials", async () => {
  const { sql } = harness;
  await sql`SET TIME ZONE 'Asia/Shanghai'`;
  await migrateThrough(sql, beforeDualSlot);
  await sql`INSERT INTO client (client_code, client_name, client_secret, ext_attributes, sso_secret, sso_credential_id, sso_secret_updated_at)
    VALUES ('tender', 'Tender', 'internal', '{}', 'fixture-private', gen_random_uuid(), '2026-12-10 01:02:03.456789Z'),
      ('portal', 'Portal', 'internal', '{}', ' other-secret ', gen_random_uuid(), now()),
      ('empty', 'Empty', 'internal', '{}', NULL, NULL, NULL)`;
  await sql`UPDATE client SET sso_enabled = true, sso_config =
    '{"protocol":"custom-sso","callbackEndpoints":["https://example.test/tender/sso/callback"],
      "validRedirectUrls":["https://example.test/tender/*"],"subjectClaims":["subjectIdentifier"]}'
    WHERE client_code = 'tender'`;
  const journal = await migrationJournal(sql);
  const directFailure = await captureRejection(migrateThrough(sql, dualSlot));
  expect(extractPostgresError(directFailure)?.code).toBe("P0001");
  expect(await migrationJournal(sql)).toEqual(journal);
  for (const run of [() => migrateDualSlot(), () => migrateDualSlot({ ...peppers, activeKeyVersion: "missing" })]) {
    const error = await captureRejection(run());
    expect(String(error)).not.toContain("fixture-private");
    expect(await migrationJournal(sql)).toEqual(journal);
    const [unchanged] =
      await sql`SELECT sso_secret, to_regclass('client_sso_secret') AS target FROM client WHERE client_code='tender'`;
    expect(unchanged).toEqual({ sso_secret: "fixture-private", target: null });
  }
  await assertDualSlotUpgrade();
  expect((await sql`SELECT client_secret FROM client WHERE client_code='tender'`)[0]?.client_secret).toBe("internal");
  await sql`DELETE FROM client_sso_secret WHERE client_code='portal'`;
  await sql`UPDATE client_sso_secret SET revoked_at=now() WHERE client_code='tender'`;
  const revoked = await sql`SELECT * FROM client_sso_secret`;
  await migrateDualSlot();
  expect([...(await sql`SELECT * FROM client_sso_secret`)]).toEqual([...revoked]);
});

test("dual-slot upgrade rolls back invalid legacy credentials", async () => {
  const { sql } = harness;
  await migrateThrough(sql, beforeDualSlot);
  await sql`INSERT INTO client (client_code, client_name, client_secret, ext_attributes, sso_secret, sso_credential_id, sso_secret_updated_at)
    VALUES ('invalid', 'Invalid', 'internal', '{}', ' ', gen_random_uuid(), now())`;
  const journal = await migrationJournal(sql);
  expect(await captureRejection(migrateDualSlot(peppers))).toBeInstanceOf(Error);
  expect(await migrationJournal(sql)).toEqual(journal);
  expect((await sql`SELECT sso_secret FROM client`)[0]?.sso_secret).toBe(" ");
});

const beforeUnifiedCallbacks = "20261205022923_simplify_subject_access_and_post_publication";

function legacyCustomSsoClient(clientCode: string, redirectUrls: string[], callbackEndpoint?: string) {
  const config = {
    protocol: "custom-sso",
    callbackType: callbackEndpoint ? "business" : "managed",
    ...(callbackEndpoint ? { callbackEndpoint } : {}),
    validRedirectUrls: redirectUrls,
    subjectClaims: ["subjectIdentifier"],
  };
  return harness.sql`
    INSERT INTO client (client_code, client_name, client_secret, ext_attributes, sso_enabled, sso_config)
    VALUES (${clientCode}, ${clientCode}, 'internal-secret', '{}', true, ${JSON.stringify(config)}::text::jsonb)
  `;
}

test("one migration run includes credentials generated by the earlier callback migration", async () => {
  await migrateThrough(harness.sql, beforeUnifiedCallbacks);
  await legacyCustomSsoClient("portal", ["https://portal.example/work/*"]);
  const journal = await migrationJournal(harness.sql);
  expect(await captureRejection(migrateDualSlot())).toBeInstanceOf(Error);
  expect(await migrationJournal(harness.sql)).toEqual(journal);
  await migrateDualSlot(peppers);
  expect([...(await harness.sql`SELECT client_code, slot, pepper_version FROM client_sso_secret`)]).toEqual([
    { client_code: "portal", slot: "current", pepper_version: "v2" },
  ]);
});

test("existing Custom SSO clients migrate to concrete, ordered callbacks and retain configured credentials", async () => {
  await migrateThrough(harness.sql, beforeUnifiedCallbacks);
  const validRedirectUrls = [
    "https://second.example/work/*",
    "https://FIRST.example:443/work",
    "https://first.example/other",
  ];
  await legacyCustomSsoClient("iam", validRedirectUrls);
  await legacyCustomSsoClient("iam-admin", ["http://admin.example:80/iam-admin/*"]);
  await legacyCustomSsoClient("portal", ["https://portal.example/work/*"]);
  await legacyCustomSsoClient(
    "external",
    ["https://*.example.com/work/*"],
    "https://broker.example/complete?tenant=one#",
  );
  await harness.sql`
    UPDATE client
    SET sso_secret = 'configured-sso-secret', sso_credential_id = gen_random_uuid(), sso_secret_updated_at = now()
    WHERE client_code = 'external'
  `;

  await migrateThrough(harness.sql, beforeDualSlot);

  const clients = await harness.sql`
    SELECT client_code, sso_config, sso_secret, sso_credential_id, sso_secret_updated_at
    FROM client ORDER BY client_code COLLATE "C"
  `;
  expect(
    clients.map((row) => ({
      code: row.client_code,
      config: row.sso_config,
    })),
  ).toEqual([
    {
      code: "external",
      config: {
        protocol: "custom-sso",
        callbackEndpoints: ["https://broker.example/complete?tenant=one"],
        validRedirectUrls: ["https://*.example.com/work/*"],
        subjectClaims: ["subjectIdentifier", "profile:custom_attributes"],
      },
    },
    {
      code: "iam",
      config: {
        protocol: "custom-sso",
        callbackEndpoints: ["https://first.example/portal/sso/callback", "https://second.example/portal/sso/callback"],
        validRedirectUrls,
        subjectClaims: ["subjectIdentifier"],
      },
    },
    {
      code: "iam-admin",
      config: {
        protocol: "custom-sso",
        callbackEndpoints: ["http://admin.example/iam-admin/sso/callback"],
        validRedirectUrls: ["http://admin.example:80/iam-admin/*"],
        subjectClaims: ["subjectIdentifier", "profile:custom_attributes"],
      },
    },
    {
      code: "portal",
      config: {
        protocol: "custom-sso",
        callbackEndpoints: ["https://portal.example/sso/callback"],
        validRedirectUrls: ["https://portal.example/work/*"],
        subjectClaims: ["subjectIdentifier", "profile:custom_attributes"],
      },
    },
  ]);
  for (const client of clients) {
    expect(ClientSsoConfigSchema.safeParse(client.sso_config).success).toBe(true);
  }
  expect(clients[0]?.sso_secret).toBe("configured-sso-secret");
  for (const client of clients.slice(1)) {
    expect(client.sso_secret).toMatch(/^[0-9a-f]{64}$/u);
    expect(client.sso_credential_id).toBeString();
    expect(Date.parse(client.sso_secret_updated_at)).toBeGreaterThan(0);
  }
  await assertDualSlotUpgrade();
});

test.each(["*.example.com", "%2a.example.com", "nested.%2A.example.com"])(
  "the callback migration rejects wildcard host %s and leaves the preceding schema and data intact",
  async (host) => {
    await migrateThrough(harness.sql, beforeUnifiedCallbacks);
    await legacyCustomSsoClient("wildcard-rp", [`https://${host}/work/*`]);
    await legacyCustomSsoClient("standard", ["https://standard.example/work/*"], "https://standard.example/callback");
    const before = await harness.sql`SELECT client_code, sso_config, sso_secret FROM client ORDER BY client_code`;
    const journal = await migrationJournal(harness.sql);

    const failure = await captureRejection(migrateThrough(harness.sql));
    expect(extractPostgresError(failure)?.code).toBe("P0001");
    expect(failure).toMatchObject({
      cause: {
        message:
          "Custom SSO client wildcard-rp has a wildcard redirect host. Supply concrete callbackEndpoints before cutover.",
      },
    });
    const after = await harness.sql`SELECT client_code, sso_config, sso_secret FROM client ORDER BY client_code`;
    expect([...after]).toEqual([...before]);
    expect(await migrationJournal(harness.sql)).toEqual(journal);
  },
);

test.each([
  { redirect: "https://app.example/work/*", callback: "https://app.example/callback#fragment" },
  { redirect: "https://app.example/*", callback: "https://app.example/call*" },
  { redirect: "https://invalid host.example/work", callback: undefined },
])("the callback migration identifies invalid endpoints for $redirect $callback", async ({ redirect, callback }) => {
  await migrateThrough(harness.sql, beforeUnifiedCallbacks);
  await legacyCustomSsoClient("invalid-rp", [redirect], callback);

  const failure = await captureRejection(migrateThrough(harness.sql));
  expect(extractPostgresError(failure)?.code).toBe("P0001");
  expect(failure).toMatchObject({
    cause: { message: expect.stringContaining("Custom SSO client invalid-rp has invalid callbackEndpoints.") },
  });
});

test("the callback migration rejects non-ASCII managed hosts that could collide under Punycode normalization", async () => {
  await migrateThrough(harness.sql, beforeUnifiedCallbacks);
  await legacyCustomSsoClient("idn-rp", ["https://bücher.example/a", "https://xn--bcher-kva.example/b"]);
  const before = await harness.sql`SELECT client_code, sso_config, sso_secret FROM client ORDER BY client_code`;
  const journal = await migrationJournal(harness.sql);

  const failure = await captureRejection(migrateThrough(harness.sql));
  expect(extractPostgresError(failure)?.code).toBe("P0001");
  expect(failure).toMatchObject({
    cause: {
      message:
        "Custom SSO client idn-rp has a non-ASCII redirect host. Supply concrete ASCII/Punycode callbackEndpoints before cutover.",
    },
  });
  expect([...(await harness.sql`SELECT client_code, sso_config, sso_secret FROM client ORDER BY client_code`)]).toEqual(
    [...before],
  );
  expect(await migrationJournal(harness.sql)).toEqual(journal);
});

test("seeds responsibility types and backfills only open assignments from the existing catalog", async () => {
  await migrateThrough(harness.sql, "20261207012136_unify_custom_sso_callbacks");
  await harness.sql`
    INSERT INTO organization_responsibility_assignment
      (employment_id, type_code, target_organization_id, status, start_time, end_time)
    VALUES
      (100, 'head', 20, 1, '2026-08-01T00:00:00Z', NULL),
      (100, 'supervising', 20, 2, '2026-08-01T00:00:00Z', NULL),
      (101, 'supervising', 20, 1, '2026-08-01T00:00:00Z', NULL),
      (100, 'head', 20, 3, '2026-08-01T00:00:00Z', '2026-08-02T00:00:00Z'),
      (100, 'supervising', 20, 3, '2026-08-01T00:00:00Z', '2026-08-02T00:00:00Z')
  `;

  await migrateThrough(harness.sql);

  expect([
    ...(await harness.sql`
    SELECT code, name, description, assignment_cardinality, display_order, enabled
    FROM organization_responsibility_type ORDER BY display_order
  `),
  ]).toEqual([
    {
      code: "head",
      name: "负责人",
      description: "对目标组织承担负责人责任。",
      assignment_cardinality: "single",
      display_order: 10,
      enabled: true,
    },
    {
      code: "supervising",
      name: "分管领导",
      description: "对目标组织承担分管领导责任。",
      assignment_cardinality: "multiple",
      display_order: 20,
      enabled: true,
    },
  ]);
  expect([
    ...(await harness.sql`
    SELECT employment_id, type_code, status, open_cardinality
    FROM organization_responsibility_assignment ORDER BY id
  `),
  ]).toEqual([
    { employment_id: 100, type_code: "head", status: 1, open_cardinality: "single" },
    { employment_id: 100, type_code: "supervising", status: 2, open_cardinality: "multiple" },
    { employment_id: 101, type_code: "supervising", status: 1, open_cardinality: "multiple" },
    { employment_id: 100, type_code: "head", status: 3, open_cardinality: null },
    { employment_id: 100, type_code: "supervising", status: 3, open_cardinality: null },
  ]);
});
