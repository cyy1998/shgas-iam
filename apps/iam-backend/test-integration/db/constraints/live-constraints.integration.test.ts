import { expect, test } from "bun:test";
import type { DbClient } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import {
  employments,
  insertUserSchema,
  ORGANIZATION_CODE_UNIQUE_INDEX,
  updateUserSchema,
  users,
  userWechatExternalBindings,
} from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedClient, seedOrganization, seedUser } from "@backend/platform/db/testing/seed";
import { ClientSsoConfigSchema, EmploymentStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api-postgres";
import { and, eq } from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { drizzle } from "drizzle-orm/postgres-js";
import { z } from "zod";
import { createGenericClientRepository } from "../../../src/identity/client-snapshot/internal/postgres";
import { createPostgresTestHarness } from "../support/postgres-harness";

const harness = useDrizzlePostgresTestHarness({ client: { onnotice: () => {} } });

test("organization codes are case-sensitive and a duplicate exposes PostgreSQL metadata through Drizzle", async () => {
  const { db } = harness();
  const first = await seedOrganization(db, { orgCode: "HQ" });
  const second = await seedOrganization(db, { orgCode: "hq" });
  expect([first.orgCode, second.orgCode]).toEqual(["HQ", "hq"]);

  const failure = await captureRejection(seedOrganization(db, { orgCode: "HQ" }));
  expect(failure).toBeInstanceOf(DrizzleQueryError);
  expect(extractPostgresError(failure)).toEqual({ code: "23505", constraint: ORGANIZATION_CODE_UNIQUE_INDEX });
});

test("employment dates accept open bounds and reject equal or reversed bounded periods", async () => {
  const { db, sql } = harness();
  const columns = await sql`
    SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'employment'
      AND column_name IN ('start_time', 'end_time') ORDER BY column_name
  `;
  expect([...columns]).toEqual([
    { column_name: "end_time", data_type: "date", is_nullable: "YES", column_default: null },
    { column_name: "start_time", data_type: "date", is_nullable: "YES", column_default: null },
  ]);

  const relationship = { userId: 1, orgId: 2, posId: 3 };
  const rows = await db
    .insert(employments)
    .values([
      relationship,
      { ...relationship, userId: 2, startTime: "2026-11-13" },
      { ...relationship, userId: 3, endTime: "2026-11-13" },
    ])
    .returning({ startTime: employments.startTime, endTime: employments.endTime });
  expect(rows).toEqual([
    { startTime: null, endTime: null },
    { startTime: "2026-11-13", endTime: null },
    { startTime: null, endTime: "2026-11-13" },
  ]);

  for (const endTime of ["2026-11-13", "2026-11-12"]) {
    const failure = await captureRejection(
      db.insert(employments).values({ ...relationship, userId: 4, startTime: "2026-11-13", endTime }),
    );
    expect(extractPostgresError(failure)).toEqual({ code: "23514", constraint: "employment_period_check" });
  }
});

const openStatuses = [EmploymentStatus.Enable, EmploymentStatus.Pause, EmploymentStatus.Pending];

async function assertOpenEmploymentUniqueness(db: Pick<DbClient, "insert">, status: EmploymentStatus) {
  const relationship = { userId: 1, orgId: 2, posId: 3 };
  await db.insert(employments).values({ ...relationship, status });

  for (const duplicateStatus of openStatuses) {
    const failure = await captureRejection(db.insert(employments).values({ ...relationship, status: duplicateStatus }));
    expect(extractPostgresError(failure)).toEqual({
      code: "23505",
      constraint: "employment_active_relationship_unique_idx",
    });
  }

  const history = { ...relationship, status: EmploymentStatus.Disable };
  const deleted = { ...relationship, status: EmploymentStatus.Pending, isDelete: true };
  const allowed = await db
    .insert(employments)
    .values([
      { ...relationship, userId: 10 },
      { ...relationship, orgId: 20 },
      { ...relationship, posId: 30 },
      history,
      history,
      deleted,
      deleted,
    ])
    .returning();
  expect(allowed).toHaveLength(7);
}

test.each(openStatuses)(
  "open employment status %i excludes every other open status for the same tuple",
  async (status) => {
    await assertOpenEmploymentUniqueness(harness().db, status);
  },
);

test("employment uniqueness also holds in DDL generated from the current Drizzle definition", async () => {
  await using resources = new AsyncDisposableStack();
  const { sql, close } = await createPostgresTestHarness();
  resources.defer(close);
  const empty = await generateDrizzleJson({});
  const schema = await generateDrizzleJson({ employments });
  for (const statement of await generateMigration(empty, schema)) await sql.unsafe(statement);
  const db = drizzle({ client: sql });
  for (const status of openStatuses) {
    await assertOpenEmploymentUniqueness(db, status);
    await sql`TRUNCATE employment`;
  }
});

test("a WeCom identity is exclusive per corporation until its active binding is revoked", async () => {
  const { db } = harness();
  const owner = await seedUser(db, { wxId: "member-a" });
  const candidate = await seedUser(db);
  const identity = { corpId: "corp-a", openId: "member-a" };
  await db.insert(userWechatExternalBindings).values({ ...identity, userId: owner.id });
  await db.insert(userWechatExternalBindings).values([
    { ...identity, userId: owner.id, openId: "member-b" },
    { ...identity, userId: candidate.id, corpId: "corp-b" },
  ]);
  const reassign = () =>
    db
      .insert(userWechatExternalBindings)
      .values({ ...identity, userId: candidate.id })
      .returning();
  expect(extractPostgresError(await captureRejection(reassign()))).toEqual({
    code: "23505",
    constraint: "user_wechat_external_binding_active_identity_idx",
  });

  await db
    .update(userWechatExternalBindings)
    .set({ revokedAt: new Date() })
    .where(
      and(eq(userWechatExternalBindings.userId, owner.id), eq(userWechatExternalBindings.openId, identity.openId)),
    );
  const [replacement] = await reassign();
  expect(replacement).toMatchObject({ ...identity, userId: candidate.id, revokedAt: null });
  const [storedOwner] = await db.select({ wxId: users.wxId }).from(users).where(eq(users.id, owner.id));
  expect(storedOwner).toEqual({ wxId: "member-a" });
});

test("PostgreSQL generates unique non-null Subject Identifiers outside user write DTOs", async () => {
  const { db } = harness();
  const owner = await seedUser(db);
  const candidate = await seedUser(db);
  expect(z.uuid().parse(owner.subjectIdentifier)).not.toBe(z.uuid().parse(candidate.subjectIdentifier));
  expect("subjectIdentifier" in insertUserSchema.shape).toBe(false);
  expect("subjectIdentifier" in updateUserSchema.shape).toBe(false);

  const duplicate = await captureRejection(seedUser(db, { subjectIdentifier: owner.subjectIdentifier }));
  expect(extractPostgresError(duplicate)).toMatchObject({ code: "23505" });
  const missing = await captureRejection(
    harness().sql`UPDATE "user" SET subject_identifier = NULL WHERE id = ${candidate.id}`,
  );
  expect(extractPostgresError(missing)).toMatchObject({ code: "23502" });
});

test("Client lookups by code and Internal credential expose only the protocol-neutral projection", async () => {
  const { db } = harness();
  const client = await seedClient(db, {
    clientCode: "portal",
    clientSecret: "internal-secret",
    ssoConfig: ClientSsoConfigSchema.parse({
      protocol: "oidc",
      clientType: "confidential",
      redirectUris: ["https://rp.example/callback"],
      postLogoutRedirectUris: [],
      allowedScopes: ["openid"],
    }),
    ssoSecret: "sso-secret",
    ssoEnabled: true,
    extAttributes: { private: true },
  });
  const repository = createGenericClientRepository(db, (row) => row);
  const expected = {
    id: client.id,
    clientCode: client.clientCode,
    clientName: client.clientName,
    clientSecret: client.clientSecret,
    url: client.url,
    status: client.status,
    description: client.description,
    isDelete: client.isDelete,
    createTime: client.createTime,
    updateTime: client.updateTime,
  };
  expect(await repository.getClientByCode("portal")).toEqual(expected);
  expect(await repository.getClientBySecret("internal-secret")).toEqual(expected);
  expect(await repository.getClientBySecret("sso-secret")).toBeNull();
});

test("SSO credential slots enforce digest, version, expiry and active uniqueness", async () => {
  const { db, sql } = harness();
  await seedClient(db, { clientCode: "portal", ssoSecret: "secret" });
  const add = (slot: string, size = 32, version = "v1", expiresAt: string | null = null) => sql`
    insert into client_sso_secret(credential_id,client_code,slot,digest,pepper_version,created_at,expires_at)
    values(gen_random_uuid(),'portal',${slot},decode(repeat('ab',${size}),'hex'),${version},'2026-01-01',${expiresAt})`;
  for (const [constraint, query] of [
    ["slot_check", () => add("invalid")],
    ["digest_length_check", () => add("current", 31)],
    ["pepper_version_check", () => add("current", 32, "")],
    ["slot_expiry_check", () => add("current", 32, "v1", "2026-01-02")],
    ["slot_expiry_check", () => add("previous")],
    ["slot_expiry_check", () => add("previous", 32, "v1", "2026-01-01")],
    ["active_slot_uq", () => add("current")],
  ] as const) {
    expect(extractPostgresError(await captureRejection(query()))).toMatchObject({
      constraint: `client_sso_secret_${constraint}`,
    });
  }
  await add("previous", 32, "v1", "2026-01-02");
  await sql`update client_sso_secret set revoked_at=now() where client_code='portal'`;
  await add("current");
  await add("previous", 32, "v1", "2026-01-02");
});

test("accepts explicit Custom SSO callback endpoints and enforces the storage shape", async () => {
  const { sql } = harness();
  const config = {
    protocol: "custom-sso",
    callbackEndpoints: ["https://rp.example/callback"],
    validRedirectUrls: ["https://rp.example/*"],
    subjectClaims: ["subjectIdentifier"],
  };
  await sql`
    INSERT INTO client (client_code, client_name, client_secret, ext_attributes, sso_enabled, sso_config)
    VALUES ('current', 'Portal', 'fixture-secret', '{}', true, ${JSON.stringify(config)}::text::jsonb)
  `;

  for (const value of [
    { ...config, orcas: { enabled: true } },
    { ...config, orcas: { enabled: false } },
    { ...config, catalogVersion: 2 },
    { ...config, callbackType: "managed" },
    { ...config, callbackEndpoint: "https://rp.example/legacy" },
    { ...config, callbackEndpoints: undefined },
    { ...config, callbackEndpoints: [] },
    { ...config, callbackEndpoints: "https://rp.example/callback" },
    { ...config, callbackEndpoints: null },
    { ...config, callbackEndpoints: [null] },
    { ...config, callbackEndpoints: [123] },
    { ...config, callbackEndpoints: ["ftp://bad"] },
    { ...config, callbackEndpoints: ["https://a.example/cb#frag"] },
    { ...config, callbackEndpoints: ["https://a.example/*"] },
    { ...config, callbackEndpoints: ["https://a.example/a b"] },
    { ...config, subjectClaims: [] },
  ]) {
    const failure = await captureRejection(sql`
      UPDATE client SET sso_config = ${JSON.stringify(value)}::text::jsonb WHERE client_code = 'current'
    `);
    expect(extractPostgresError(failure)).toEqual({ code: "23514", constraint: "client_sso_config_check" });
  }
  const [stored] = await sql`SELECT sso_config FROM client WHERE client_code = 'current'`;
  expect(stored?.sso_config).toEqual(config);
});

test("enforces refreshToken shape and TTL bounds inside client_sso_config_check", async () => {
  const { sql } = harness();
  const oidcBase = {
    protocol: "oidc",
    clientType: "confidential",
    redirectUris: ["https://rp.example/callback"],
    postLogoutRedirectUris: [],
    allowedScopes: ["openid"],
  };
  const customBase = {
    protocol: "custom-sso",
    callbackEndpoints: ["https://rp.example/callback"],
    validRedirectUrls: ["https://rp.example/*"],
    subjectClaims: ["subjectIdentifier"],
  };

  await sql`
    INSERT INTO client (client_code, client_name, client_secret, ext_attributes, sso_enabled, sso_config)
    VALUES ('rt-client', 'RT', 'fixture-secret', '{}', true, ${JSON.stringify({
      ...oidcBase,
      refreshToken: { enabled: true, accessTokenTtlSeconds: 900, ttlSeconds: 86_400 },
    })}::text::jsonb)
  `;

  await sql`
    UPDATE client
    SET sso_config = ${JSON.stringify({
      ...customBase,
      refreshToken: { enabled: true, ttlSeconds: 3600 },
    })}::text::jsonb
    WHERE client_code = 'rt-client'
  `;

  await sql`
    UPDATE client
    SET sso_config = '{"protocol":"custom-sso","callbackEndpoints":["https://rp.example/callback"],"validRedirectUrls":["https://rp.example/*"],"subjectClaims":["subjectIdentifier"],"refreshToken":{"enabled":true,"accessTokenTtlSeconds":60.0,"ttlSeconds":3600.0}}'::jsonb
    WHERE client_code = 'rt-client'
  `;

  for (const badRefresh of [
    null,
    true,
    {},
    { enabled: "true" },
    { enabled: true, extra: 1 },
    { enabled: true, accessTokenTtlSeconds: 0 },
    { enabled: true, accessTokenTtlSeconds: -10 },
    { enabled: true, accessTokenTtlSeconds: 1.5 },
    { enabled: true, accessTokenTtlSeconds: "900" },
    { enabled: true, accessTokenTtlSeconds: 315_360_001 },
    { enabled: true, ttlSeconds: 0 },
    { enabled: true, ttlSeconds: 315_360_001 },
    { enabled: true, accessTokenTtlSeconds: 3600, ttlSeconds: 900 },
  ]) {
    for (const base of [oidcBase, customBase]) {
      const failure = await captureRejection(sql`
        UPDATE client
        SET sso_config = ${JSON.stringify({ ...base, refreshToken: badRefresh })}::text::jsonb
        WHERE client_code = 'rt-client'
      `);
      expect(extractPostgresError(failure)).toEqual({ code: "23514", constraint: "client_sso_config_check" });
    }
  }
});

test("responsibility indexes cover every target organization", async () => {
  const { sql } = harness();
  const indexes = await sql`
    SELECT ind.indexrelid::regclass::text AS name, am.amname AS method, ind.indisvalid AS valid,
      ind.indisunique AS is_unique, pg_get_expr(ind.indpred, ind.indrelid) AS predicate,
      ARRAY(SELECT pg_get_indexdef(ind.indexrelid, i, true) FROM generate_series(1, ind.indnatts::int) AS i) AS columns
    FROM pg_index ind
    JOIN pg_class idx ON idx.oid = ind.indexrelid
    JOIN pg_am am ON am.oid = idx.relam
    WHERE ind.indexrelid IN (
      'org_resp_assignment_target_organization_id_idx'::regclass
    )
    ORDER BY name
  `;
  expect([...indexes]).toEqual([
    {
      name: "org_resp_assignment_target_organization_id_idx",
      method: "btree",
      valid: true,
      is_unique: false,
      predicate: null,
      columns: ["target_organization_id"],
    },
  ]);
});

test("OIDC back-channel session requirements depend on an HTTP(S) logout URI", async () => {
  const { sql } = harness();
  const config = {
    protocol: "oidc",
    clientType: "confidential",
    redirectUris: ["https://rp.example/callback"],
    postLogoutRedirectUris: [],
    allowedScopes: ["openid"],
  };
  const backchannelLogoutUri = "https://rp.example/logout";
  await sql`INSERT INTO client (client_code, client_name, client_secret, ext_attributes, sso_config)
    VALUES ('rp', 'Portal', 'fixture-secret', '{}', ${JSON.stringify({ ...config, backchannelLogoutUri })}::text::jsonb)`;
  const update = (fields: Record<string, unknown>) =>
    sql`UPDATE client SET sso_config = ${JSON.stringify({ ...config, ...fields })}::text::jsonb WHERE client_code = 'rp'`;
  for (const backchannelLogoutSessionRequired of [true, false]) {
    await update({ backchannelLogoutUri, backchannelLogoutSessionRequired });
  }
  for (const invalid of [
    { backchannelLogoutSessionRequired: true },
    { backchannelLogoutSessionRequired: false },
    { backchannelLogoutUri, backchannelLogoutSessionRequired: "true" },
    { backchannelLogoutUri, backchannelLogoutSessionRequired: null },
    ...[
      null,
      42,
      "",
      "ftp://rp.example/logout",
      "https://rp.example/*",
      "https://rp.example/a b",
      "https://rp.example/#",
    ].map((uri) => ({ backchannelLogoutUri: uri })),
  ]) {
    expect(extractPostgresError(await captureRejection(update(invalid)))).toEqual({
      code: "23514",
      constraint: "client_sso_config_check",
    });
  }
});

test("back-channel deliveries retain independent snapshots and enforce processing and completion states", async () => {
  const { sql } = harness();
  const [row] = await sql`
    INSERT INTO oidc_backchannel_logout_delivery
      (id, client_code, issuer, subject_identifier, backchannel_logout_uri, trigger_reason, status, next_attempt_at, created_at)
    VALUES (gen_random_uuid(), 'removed', 'https://iam.example', 'subject', 'https://rp.example/logout', 'logout', 'pending', now(), now())
    RETURNING attempts, max_attempts, sid
  `;
  expect(row).toEqual({ attempts: 0, max_attempts: 6, sid: null });
  const processing = { processing_token: crypto.randomUUID(), processing_started_at: new Date().toISOString() };
  const delivered_at = new Date().toISOString();
  for (const [check, invalid] of [
    ["status", { status: "unknown" }],
    ["processing", { status: "processing" }],
    ["processing", { status: "processing", processing_token: processing.processing_token }],
    ["processing", { status: "processing", processing_started_at: processing.processing_started_at }],
    ["processing", processing],
    ["processing", { processing_token: processing.processing_token }],
    ["processing", { processing_started_at: processing.processing_started_at }],
    ["delivered", { status: "delivered" }],
    ["delivered", { delivered_at }],
    ["attempts", { attempts: -1 }],
    ["attempts", { max_attempts: 0 }],
    ["non_empty", { issuer: "" }],
    ["non_empty", { subject_identifier: "" }],
    ["non_empty", { backchannel_logout_uri: "" }],
  ] as const) {
    const failure = await captureRejection(sql`UPDATE oidc_backchannel_logout_delivery SET ${sql(invalid)}`);
    expect(extractPostgresError(failure)).toEqual({ code: "23514", constraint: `oidc_bcl_delivery_${check}_check` });
  }
  await sql`UPDATE oidc_backchannel_logout_delivery SET status = 'processing', ${sql(processing)}`;
  await sql`UPDATE oidc_backchannel_logout_delivery SET status = 'failed', processing_token = NULL, processing_started_at = NULL`;
  await sql`UPDATE oidc_backchannel_logout_delivery SET status = 'delivered', delivered_at = ${delivered_at}`;
});

test("a client session tracks distinct non-empty issuers until the session is removed", async () => {
  const { db, sql } = harness();
  const user = await seedUser(db);
  const root = crypto.randomUUID();
  const session = crypto.randomUUID();
  await sql`INSERT INTO user_session (id, user_id, token_digest, access_version, auth_time, amr, expires_at)
    VALUES (${root}, ${user.id}, decode(repeat('ab', 32), 'hex'), 1, now(), ARRAY['pwd'], now() + interval '1 hour')`;
  await sql`INSERT INTO client_session (id, user_session_id, client_code, protocol, user_id, expires_at)
    VALUES (${session}, ${root}, 'rp', 'oidc', ${user.id}, now() + interval '1 hour')`;
  const record = (issuer: string) =>
    sql`INSERT INTO oidc_client_session_issuer (client_session_id, issuer, created_at, last_issued_at)
      VALUES (${session}, ${issuer}, now(), now())`;
  await record("https://iam.example");
  await record("https://internal.example");
  expect(extractPostgresError(await captureRejection(record("https://iam.example")))).toEqual({
    code: "23505",
    constraint: "oidc_client_session_issuer_pkey",
  });
  expect(extractPostgresError(await captureRejection(record("")))).toEqual({
    code: "23514",
    constraint: "oidc_client_session_issuer_non_empty_check",
  });
  await sql`DELETE FROM user_session WHERE id = ${root}`;
  expect(await sql`SELECT issuer FROM oidc_client_session_issuer WHERE client_session_id = ${session}`).toHaveLength(0);
});
