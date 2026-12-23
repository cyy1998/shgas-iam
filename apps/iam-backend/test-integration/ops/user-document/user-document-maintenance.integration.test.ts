import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createSubjectFactsRedisCache } from "@backend/documents/core/user";
import { createCurrentUserDocumentPostgresReadiness } from "@backend/documents/core/user/maintenance";
import {
  ClientDelegationStatus,
  ClientStatus,
  OrganizationStatus,
  OrganizationType,
  RoleStatus,
  UserStatus,
} from "@iam/contracts-core";
import { requireDedicatedRedisTestUrl, resetRedisTestDatabase } from "@iam/test-support/external-test-resources";
import Redis from "ioredis";
import { createOpsDocumentWorker } from "../support/document-worker";
import { createOpsPostgresTestHarness } from "../support/postgres-test-harness";
import { runOpsCommand } from "../support/run-ops-command";

let stopExecutors: Array<() => Promise<void> | void>;
let pg: Awaited<ReturnType<typeof createOpsPostgresTestHarness>>;
beforeAll(async () => {
  pg = await createOpsPostgresTestHarness();
});
afterAll(async () => {
  await pg?.close();
});
beforeEach(async () => {
  stopExecutors = [];
  await pg.reset();
});
afterEach(async () => {
  if (stopExecutors.length) await resetRedisTestDatabase(stopExecutors);
});

test("full User Document maintenance rebuilds every account and repeats PostgreSQL verification after source smoke", async () => {
  const fixture = await createMaintenanceFixture();
  const { sql } = fixture.pg;
  const sourceBefore = await fixture.sourceInventory();
  await sql`INSERT INTO user_document (user_id,subject_identifier,schema_version,source_version,requested_version,published_at,search_visible)
    SELECT id,subject_identifier,1,1,1,NOW(),false FROM "user" WHERE id=1`;
  const initialPostgres = await fixture.command("verify-postgres", 1);
  expect(initialPostgres.output).toContain('"code":"document-version-mismatch"');
  expect(initialPostgres.output).toContain('"code":"document-missing"');

  const backfill = await fixture.command("backfill", 0, ["--batch-size", "3"]);
  expect(backfill.output).toContain('"registered":5');
  expect(backfill.output).toContain('"enqueued":5');
  expect(backfill.output).toContain('"publication":"not-verified"');
  const beforeConsumption = await fixture.command("verify-postgres", 1);
  expect(beforeConsumption.output).toContain('"status":"failed"');
  expect(beforeConsumption.output).toContain('"code":"unpublished-version"');
  const versionsBeforeRepair = await sql`SELECT user_id,requested_version,dirty_at FROM user_document ORDER BY user_id`;
  const ignored = await fixture.command("repair", 0, ["--stale-before", "1970-01-01T00:00:00Z"]);
  expect(ignored.output).toContain('"enqueued":0');
  const recovery = await fixture.command("repair", 0, [
    "--stale-before",
    new Date(Date.now() + 60_000).toISOString(),
    "--limit",
    "10",
  ]);
  expect(recovery.output).toContain('"rebuilds":0');
  const versionsAfterRepair = await sql`SELECT user_id,requested_version,dirty_at FROM user_document ORDER BY user_id`;
  expect([...versionsAfterRepair]).toEqual([...versionsBeforeRepair]);
  await fixture.startConsumer();
  await fixture.converged();
  await fixture.completeGates();
  const profiles = await sql<{ user_id: number; status: number | null; is_delete: boolean }[]>`
    SELECT user_id,status,NOT search_visible AS is_delete FROM user_document ORDER BY user_id`;
  expect([...profiles]).toEqual([
    { user_id: 1, status: UserStatus.Enable, is_delete: false },
    { user_id: 2, status: UserStatus.Disable, is_delete: false },
    { user_id: 3, status: null, is_delete: true },
    { user_id: 4, status: UserStatus.Pause, is_delete: false },
    { user_id: 5, status: UserStatus.Enable, is_delete: false },
  ]);
  const sourceAfterRebuild = await fixture.sourceInventory();
  expect(sourceAfterRebuild).toEqual(sourceBefore);
  await fixture.assertUnrelatedRedis();

  await fixture.stopConsumer();
  const versionsBeforeSmoke = await sql<
    { user_id: number; source_version: string }[]
  >`SELECT user_id,source_version FROM user_document ORDER BY user_id`;
  // The controlled source smoke changes the last inventory batch after the first complete acceptance.
  await sql`UPDATE "user" SET name='Smoke changed last user' WHERE id=5`;
  const sourceAfterSmoke = await fixture.sourceInventory();
  const stalePostgres = await fixture.command("verify-postgres", 1);
  expect(stalePostgres.output).toContain('"code":"document-authoritative-mismatch"');
  expect(stalePostgres.output).toContain('"samples":["user:5"]');

  await fixture.command("backfill", 0);
  await fixture.command("repair", 0, ["--limit", "10"]);
  await fixture.startConsumer();
  await fixture.converged();
  await fixture.assertReadOnlyCompleteGates();
  const versionsAfterSmoke = await sql<
    { user_id: number; source_version: string }[]
  >`SELECT user_id,source_version FROM user_document ORDER BY user_id`;
  expect(versionsAfterSmoke).toHaveLength(5);
  for (const row of versionsAfterSmoke) {
    const previous = versionsBeforeSmoke.find(({ user_id }) => user_id === row.user_id);
    if (!previous) throw new Error("Full backfill omitted an earlier source user");
    expect(BigInt(row.source_version) > BigInt(previous.source_version)).toBe(true);
  }
  const sourceAfterFinalGates = await fixture.sourceInventory();
  expect(sourceAfterFinalGates).toEqual(sourceAfterSmoke);
  const publishedName = await sql<{ name: string }[]>`SELECT name FROM user_document WHERE user_id=5`;
  expect([...publishedName]).toEqual([{ name: "Smoke changed last user" }]);
  await fixture.assertUnrelatedRedis();
}, 120_000);

test("complete maintenance gates reject corrupt, missing and inconsistent rows beyond the first batch without repairing them", async () => {
  const fixture = await createMaintenanceFixture();
  await fixture.command("backfill", 0);
  await fixture.startConsumer();
  await fixture.converged();
  await fixture.completeGates();
  await fixture.stopConsumer();
  const sourceBefore = await fixture.sourceInventory();
  await fixture.pg.sql`UPDATE user_document SET schema_version=1 WHERE user_id=3`;
  await fixture.pg.sql`UPDATE user_document SET role_keys=ARRAY['drift'] WHERE user_id=2`;
  await fixture.pg.sql`DELETE FROM user_document WHERE user_id=4`;
  await fixture.pg.sql`UPDATE user_document SET requested_version=requested_version+1,dirty_at=NOW() WHERE user_id=5`;
  const damagedBefore = await fixture.publicationInventory();

  const postgres = await fixture.command("verify-postgres", 1);
  for (const code of ["document-version-mismatch", "document-invalid", "document-missing", "unpublished-version"]) {
    expect(postgres.output).toContain(`"code":"${code}"`);
  }
  expect(postgres.output).toContain('"verifiedUsers":5');
  const damagedAfter = await fixture.publicationInventory();
  expect(damagedAfter).toEqual(damagedBefore);

  await fixture.command("backfill", 0);
  await fixture.command("repair", 0);
  await fixture.startConsumer();
  await fixture.converged();
  await fixture.assertReadOnlyCompleteGates();
  const sourceAfter = await fixture.sourceInventory();
  expect(sourceAfter).toEqual(sourceBefore);
  await fixture.assertUnrelatedRedis();
}, 120_000);

test("the User Document verification CLI rejects an invalid batch size and redacts the database URL", async () => {
  const fixture = await createMaintenanceFixture();
  const result = await fixture.command("verify-postgres", 1, ["--batch-size", "0"]);
  expect(result.output).toContain("User Document readiness failed");
  expect(result.output).not.toContain("PostgreSQL gate completed");
  expect(result.output).not.toContain(pg.databaseUrl);
}, 30_000);

async function createMaintenanceFixture() {
  const redisUrl = requireDedicatedRedisTestUrl();
  const redis = new Redis(redisUrl);
  stopExecutors.push(async () => {
    try {
      await redis.quit();
    } finally {
      redis.disconnect();
    }
  });
  const subjects = Array.from({ length: 5 }, () => randomUUID());
  for (const [index, subject] of subjects.entries()) {
    await pg.sql`INSERT INTO "user" (id,subject_identifier,username,name,status,is_delete,password)
      VALUES (${index + 1},${subject},${`maintenance-${index + 1}`},${`User ${index + 1}`},
        ${index === 1 || index === 2 ? UserStatus.Disable : index === 3 ? UserStatus.Pause : UserStatus.Enable},
        ${index === 2},'synthetic-password-hash')`;
  }
  await pg.sql`INSERT INTO client (id,client_code,client_name,client_secret,status,ext_attributes)
    VALUES (1,'maintenance-client','Non-target Client','synthetic-internal-secret',${ClientStatus.Enable},'{}')`;
  await pg.sql`INSERT INTO organization (id,org_code,org_name,path,level,org_type,status)
    VALUES (1,'MAINTENANCE','Non-target Organization','/1',1,${OrganizationType.Department},${OrganizationStatus.Enable})`;
  await pg.sql`INSERT INTO organization_closure (ancestor_id,descendant_id,depth) VALUES (1,1,0)`;
  await pg.sql`INSERT INTO role (id,role_code,role_name,client_id,status)
    VALUES (1,'maintenance-role','Non-target Role',1,${RoleStatus.Enable})`;
  await pg.sql`INSERT INTO client_delegation (id,delegator_user_id,delegatee_user_id,client_id,organization_scope_id,start_time,end_time,status)
    VALUES (1,1,2,1,1,NOW()-INTERVAL '1 hour',NOW()+INTERVAL '1 hour',${ClientDelegationStatus.Enable})`;
  await pg.sql`INSERT INTO audit_log (action,outcome,actor_type,actor_system_key,target_type,target_id,source_app,details)
    VALUES ('maintenance.fixture','success','system','maintenance-fixture','user',1,'worker','{"preserve":true}')`;
  const sentinel = `iam:test:profile-maintenance:${randomUUID()}:unrelated`;
  await redis.set(sentinel, "non-target-state");
  const clock = { nowDate: () => new Date() };
  const readiness = createCurrentUserDocumentPostgresReadiness({
    db: pg.db,
    clock,
    config: { buildBatchSize: 1 },
  });
  let worker: Awaited<ReturnType<typeof createOpsDocumentWorker>> | undefined;
  async function startConsumer() {
    worker = await createOpsDocumentWorker(pg, stopExecutors, redis);
    await worker.startConsumers("user");
  }
  async function stopConsumer() {
    await worker?.close();
    worker = undefined;
  }
  async function converged() {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const postgres = await readiness.verify({ batchSize: 1 });
      if (postgres.status === "passed") return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("Profile maintenance did not converge through PostgreSQL verification");
  }
  function commandEnvironment(readiness: boolean) {
    const databaseUrl = new URL(pg.databaseUrl);
    if (readiness) databaseUrl.searchParams.set("options", "-cdefault_transaction_read_only=on");
    return {
      ...process.env,
      NODE_ENV: "test",
      IAM_OPS_DATABASE_URL: databaseUrl.toString(),
      IAM_OPS_REDIS_URL: redisUrl,
      IAM_OPS_USER_DOCUMENT_BACKFILL_BATCH_SIZE: "1",
      IAM_OPS_LOG_LEVEL: "info",
      IAM_OPS_LOG_FORMAT: "json",
      FORCE_COLOR: "0",
      NO_COLOR: "1",
    };
  }
  async function command(
    operation: "backfill" | "repair" | "verify-postgres",
    expectedExitCode: number,
    args: string[] = [],
  ) {
    const readiness = operation.startsWith("verify-");
    const pending = runOpsCommand({
      args: ["user-document", operation, ...(readiness && args.length === 0 ? ["--batch-size", "1"] : []), ...args],
      env: commandEnvironment(readiness),
      expectedExitCode,
    });
    stopExecutors.push(async () => {
      await pending;
    });
    void pending.catch(() => {});
    return await pending;
  }
  async function completeGates() {
    const result = await command("verify-postgres", 0);
    expect(result.output).toContain('"status":"passed"');
    expect(result.output).toContain('"counts":{"users":5,"documents":5,"verifiedUsers":5');
  }
  async function publicationInventory() {
    const [row] = await pg.sql`SELECT
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY user_id) FROM user_document t) AS profiles,
      (SELECT jsonb_agg(id ORDER BY id) FROM pgboss.job WHERE name LIKE 'user-%') AS jobs`;
    return row;
  }
  async function assertReadOnlyCompleteGates() {
    await stopConsumer();
    const before = await publicationInventory();
    const cache = createSubjectFactsRedisCache(redis);
    const factsBefore = await Promise.all(subjects.map((subject) => cache.read(subject)));
    await completeGates();
    const after = await publicationInventory();
    expect(after).toEqual(before);
    const factsAfter = await Promise.all(subjects.map((subject) => cache.read(subject)));
    expect(factsAfter).toEqual(factsBefore);
  }
  async function sourceInventory() {
    const [row] = await pg.sql`SELECT
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM "user" t) AS users,
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM client t) AS clients,
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM organization t) AS organizations,
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM role t) AS roles,
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM client_delegation t) AS delegations,
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM audit_log t) AS audit`;
    return row;
  }
  async function assertUnrelatedRedis() {
    const value = await redis.get(sentinel);
    expect(value).toBe("non-target-state");
  }
  return {
    pg,
    command,
    startConsumer,
    stopConsumer,
    converged,
    completeGates,
    assertReadOnlyCompleteGates,
    publicationInventory,
    sourceInventory,
    assertUnrelatedRedis,
  };
}
