import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  createSubjectFactsRedisCache,
  createSubjectFactsRedisPublisher,
  DocumentFactsCacheRecordSchema,
} from "@backend/documents/core/user";
import {
  createCurrentUserDocumentReadiness,
  createSubjectAccessAuthorityRepository,
} from "@backend/documents/core/user/worker";
import { createUserDocumentCommandComposition } from "@backend/documents/jobs/documents/command";
import { createUserDocumentWorkerModule } from "@backend/documents/jobs/documents/user";
import { createSubjectAccessBarrier } from "@backend/identity/subject-access";
import { createSubjectAccessRepair } from "@backend/identity/subject-access/recovery";
import { createRedisSubjectAccessStore, createSubjectAccessBootstrap } from "@backend/identity/subject-access/redis";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { runMaintenanceCommandWithLifecycle } from "@backend/platform/runtime/maintenance";
import { redisUrlString } from "@backend/platform/runtime/redis/config";
import { runUserDocumentBackfillCommand } from "@backend/surfaces/ops/commands/user-document/user-document-backfill";
import {
  runUserDocumentPostgresGateCommand,
  runUserDocumentRedisGateCommand,
  userDocumentGateExitCode,
} from "@backend/surfaces/ops/commands/user-document/user-document-readiness";
import { parseUserDocumentRepairArgs } from "@backend/surfaces/ops/commands/user-document/user-document-repair";
import { createUserDocumentReadinessCommandComposition } from "@backend/surfaces/ops/composition/user-document-readiness-command";
import { parseUserDocumentCommandEnv } from "@backend/surfaces/ops/env";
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

test("full User Document maintenance rebuilds every account and repeats both gates after source smoke", async () => {
  const fixture = await createMaintenanceFixture();
  const { sql } = fixture.pg;
  const sourceBefore = await fixture.sourceInventory();
  await sql`INSERT INTO user_document (user_id,subject_identifier,schema_version,source_version,published_at,search_visible)
    VALUES (1,${fixture.subjects[0]!},1,1,NOW(),false)`;
  await sql`INSERT INTO user_document_rebuild_state (user_id,version,status,reason_codes)
    SELECT id,1,'pending','["unrecognized-source-change"]'::jsonb FROM "user"`;
  const legacyOutboxId = randomUUID();
  await sql`INSERT INTO user_document_outbox (id,source)
    VALUES (${legacyOutboxId},'{"change":{"kind":"user","userId":1}}'::jsonb)`;

  const initialPostgres = await fixture.run("verify-postgres", 1);
  expect(initialPostgres.output).toContain('"code":"document-version-mismatch"');
  expect(initialPostgres.output).toContain('"code":"document-missing"');
  const initialRedis = await fixture.run("verify-redis", 1);
  expect(initialRedis.output).toContain('"code":"facts-missing"');

  const backfill = await fixture.command("backfill", 0, ["--batch-size", "3"]);
  expect(backfill.output).toContain('"registered":5');
  expect(backfill.output).toContain('"enqueued":5');
  expect(backfill.output).toContain('"publication":"not-verified"');
  const beforeConsumption = await fixture.run("verify-postgres", 1);
  expect(beforeConsumption.output).toContain('"status":"failed"');
  expect(beforeConsumption.output).toContain('"code":"unprocessed-rebuild-state"');
  // Repair still wakes legacy Outbox work alongside the registered backfill rebuilds.
  const recovery = await fixture.run("repair", 0, [
    "--stale-before",
    new Date(Date.now() + 60_000).toISOString(),
    "--limit",
    "10",
  ]);
  expect(recovery.output).toContain('"outbox":{"selected":1,"enqueued":1,"failed":0}');
  expect(recovery.output).toContain('"rebuilds":{"selected":5,"enqueued":5,"failed":0}');
  await fixture.startConsumer();
  await fixture.converged();
  await fixture.completeGates();
  const [legacyReceipt] =
    await sql`SELECT status,rebuild_requests FROM user_document_outbox WHERE id=${legacyOutboxId}`;
  expect(legacyReceipt).toEqual({ status: "processed", rebuild_requests: [{ targetId: 1, version: "3" }] });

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
  const stalePostgres = await fixture.run("verify-postgres", 1);
  expect(stalePostgres.output).toContain('"code":"document-authoritative-mismatch"');
  expect(stalePostgres.output).toContain('"samples":["user:5"]');
  // A valid old cache alone cannot prove that the PostgreSQL source smoke has converged.
  await fixture.run("verify-redis", 0);

  await fixture.run("backfill", 0);
  await fixture.run("repair", 0, ["--limit", "10"]);
  await fixture.startConsumer();
  await fixture.converged();
  await fixture.assertReadOnlyCompleteGates(true);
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

test("Subject Access-only CLI reaps PostgreSQL-only stale intent without changing documents or queue inventory", async () => {
  const fixture = await createMaintenanceFixture();
  const stale = randomUUID();
  const fresh = randomUUID();
  await fixture.pg.sql`INSERT INTO subject_access_transition (id, subject_identifier, owner_token, update_time)
    VALUES (${stale}, ${fixture.subjects[0]!}, ${randomUUID()}, NOW()-INTERVAL '1 hour'),
      (${fresh}, ${fixture.subjects[1]!}, ${randomUUID()}, NOW())`;
  const publicationBefore = await fixture.publicationInventory();
  const sourceBefore = await fixture.sourceInventory();
  const keysBefore = (await fixture.redis.keys("*")).sort();
  const valuesBefore = await Promise.all(keysBefore.map((key) => fixture.redis.dump(key)));
  const result = await fixture.command("repair", 0, ["--subject-access-only", "--limit", "1"]);
  expect(result.output).toContain('"rolledBack":1');
  expect(result.output).not.toContain("User Document repair wakeups finished");
  const intents = await fixture.pg.sql`SELECT id,status,target_state FROM subject_access_transition ORDER BY id`;
  expect([...intents].find((row) => row.id === stale)).toMatchObject({
    status: "rolled_back",
    target_state: "rollback",
  });
  expect([...intents].find((row) => row.id === fresh)).toMatchObject({ status: "pending", target_state: null });
  const publicationAfter = await fixture.publicationInventory();
  const sourceAfter = await fixture.sourceInventory();
  const keysAfter = (await fixture.redis.keys("*")).sort();
  const valuesAfter = await Promise.all(keysAfter.map((key) => fixture.redis.dump(key)));
  expect(publicationAfter).toEqual(publicationBefore);
  expect(sourceAfter).toEqual(sourceBefore);
  expect(keysAfter).toEqual(keysBefore);
  expect(valuesAfter).toEqual(valuesBefore);
  const applicationName = result.output.match(/"applicationName":"([^"]+)"/u)?.[1];
  if (!applicationName) throw new Error("Ops omitted its PostgreSQL invocation identity");
  const connections = await fixture.pg.sql`SELECT pid FROM pg_stat_activity
    WHERE application_name=${applicationName} OR application_name=${`${applicationName}-cancel`}`;
  expect([...connections]).toEqual([]);
}, 30_000);

test("repair preserves exhausted work and explicitly retries only the requested version", async () => {
  const fixture = await createMaintenanceFixture();
  await fixture.run("backfill", 0);
  await fixture.startConsumer();
  await fixture.converged();
  await fixture.stopConsumer();
  const sourceBefore = await fixture.sourceInventory();
  await fixture.pg.sql`UPDATE user_document_rebuild_state
    SET post_publication_status='failed',post_publication_attempts=5,
      post_publication_completed_at=NULL,post_publication_error='RedisUnavailable'
    WHERE user_id IN (1,2)`;
  const [before] = await fixture.pg.sql<{ version: string }[]>`
    SELECT post_publication_version AS version FROM user_document_rebuild_state WHERE user_id=1`;
  if (!before) throw new Error("Missing exhausted publication fixture");
  const exhausted = await fixture.run("repair", "User Document repair remains incomplete", ["--limit", "1"]);
  expect(exhausted.output).toContain('"exhausted":2');
  const unchanged = await fixture.pg.sql`SELECT user_id,post_publication_status,post_publication_attempts
    FROM user_document_rebuild_state WHERE user_id IN (1,2) ORDER BY user_id`;
  expect([...unchanged]).toEqual([
    { user_id: 1, post_publication_status: "failed", post_publication_attempts: 5 },
    { user_id: 2, post_publication_status: "failed", post_publication_attempts: 5 },
  ]);
  await fixture.run(
    "repair",
    "Explicit retry requires an exhausted failed or stale publication of the specified version",
    ["--retry-user-id", "1", "--retry-version", String(BigInt(before.version) + 1n)],
  );
  const retry = await fixture.run("repair", 0, ["--retry-user-id", "1", "--retry-version", before.version]);
  expect(retry.output).toContain('"completed":1');
  const states = await fixture.pg.sql`SELECT user_id,post_publication_status,post_publication_attempts
    FROM user_document_rebuild_state WHERE user_id IN (1,2) ORDER BY user_id`;
  expect([...states]).toEqual([
    { user_id: 1, post_publication_status: "processed", post_publication_attempts: 1 },
    { user_id: 2, post_publication_status: "failed", post_publication_attempts: 5 },
  ]);
  await fixture.pg.sql`UPDATE user_document_rebuild_state SET post_publication_status='failed',
    post_publication_attempts=5,post_publication_completed_at=NULL,post_publication_error='RedisUnavailable'
    WHERE user_id=3`;
  const forced = await fixture.run("repair", 0, ["--force", "--limit", "10"]);
  expect(forced.output).toContain('"force":true');
  expect(forced.output).toContain('"completed":2');
  const bulkStates = await fixture.pg.sql`SELECT user_id,post_publication_status,post_publication_attempts
    FROM user_document_rebuild_state WHERE user_id IN (1,2,3) ORDER BY user_id`;
  expect([...bulkStates]).toEqual([
    { user_id: 1, post_publication_status: "processed", post_publication_attempts: 1 },
    { user_id: 2, post_publication_status: "processed", post_publication_attempts: 1 },
    { user_id: 3, post_publication_status: "processed", post_publication_attempts: 1 },
  ]);
  const sourceAfter = await fixture.sourceInventory();
  expect(sourceAfter).toEqual(sourceBefore);
  await fixture.assertUnrelatedRedis();
}, 120_000);

test("complete maintenance gates reject corrupt, missing and inconsistent rows beyond the first batch without repairing them", async () => {
  const fixture = await createMaintenanceFixture();
  await fixture.run("backfill", 0);
  await fixture.startConsumer();
  await fixture.converged();
  await fixture.completeGates();
  await fixture.stopConsumer();
  const sourceBefore = await fixture.sourceInventory();
  const cache = createSubjectFactsRedisCache(fixture.redis);
  const raw = await cache.read(fixture.subjects[0]!);
  if (raw === null) throw new Error("Complete maintenance omitted the first subject");
  const record = DocumentFactsCacheRecordSchema.parse(JSON.parse(raw));
  if (record.kind !== "document") throw new Error("First inventory user must be live");
  await cache.publish({
    ...record,
    facts: { ...record.facts, profile: { ...record.facts.profile, name: "Different published name" } },
  });
  await fixture.pg.sql`UPDATE user_document SET schema_version=1 WHERE user_id=3`;
  await fixture.pg.sql`UPDATE user_document SET role_keys=ARRAY['drift'] WHERE user_id=2`;
  await fixture.pg.sql`DELETE FROM user_document WHERE user_id=4`;
  await fixture.pg.sql`UPDATE user_document_rebuild_state SET version=version+1 WHERE user_id=5`;
  const damagedBefore = await fixture.publicationInventory();
  const cacheBefore = await Promise.all(fixture.subjects.map((subject) => cache.read(subject)));

  const postgres = await fixture.run("verify-postgres", 1);
  for (const code of ["document-version-mismatch", "document-invalid", "document-missing", "document-not-current"]) {
    expect(postgres.output).toContain(`"code":"${code}"`);
  }
  expect(postgres.output).toContain('"verifiedUsers":5');
  const redis = await fixture.run("verify-redis", 1);
  expect(redis.output).toContain('"code":"facts-mismatch"');
  expect(redis.output).toContain('"code":"facts-without-current-document"');
  expect(redis.output).toContain('"verifiedUsers":5');
  const damagedAfter = await fixture.publicationInventory();
  expect(damagedAfter).toEqual(damagedBefore);
  const cacheAfter = await Promise.all(fixture.subjects.map((subject) => cache.read(subject)));
  expect(cacheAfter).toEqual(cacheBefore);

  await fixture.run("backfill", 0);
  await fixture.run("repair", 0);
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
  const redisConfig = redisUrlString().parse(redisUrl);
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
  await pg.sql`INSERT INTO client (id,client_code,client_name,client_secret,status,ext_attributes,sso_secret,sso_credential_id,sso_secret_updated_at)
    VALUES (1,'maintenance-client','Non-target Client','synthetic-internal-secret',${ClientStatus.Enable},'{}',
      'synthetic-sso-secret',${randomUUID()},NOW())`;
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
  const logger = createLogger({
    nodeEnv: "test",
    logLevel: "silent",
    logFormat: "json",
    sourceApp: LoggerSourceApp.Ops,
  });
  const store = createRedisSubjectAccessStore({ redis });
  const barrier = createSubjectAccessBarrier({ store, clock, random: { uuid: randomUUID } });
  const bootstrap = createSubjectAccessBootstrap({ redis, random: { uuid: randomUUID } });
  await bootstrap.seedMany(
    subjects.map((subjectIdentifier, index) => ({
      subjectIdentifier,
      state: index === 0 || index === 4 ? ("enabled" as const) : ("disabled" as const),
    })),
    new Date(),
  );
  const repair = createSubjectAccessRepair({
    authority: createSubjectAccessAuthorityRepository({
      db: pg.db,
      subjectFactsPublisher: createSubjectFactsRedisPublisher(redis),
    }),
    backlog: store,
    barrier,
    logger,
  });
  const readiness = createCurrentUserDocumentReadiness({
    db: pg.db,
    subjectFactsRedis: redis,
    subjectAccessBootstrap: bootstrap,
    clock,
    config: { buildBatchSize: 1 },
  });
  let module: ReturnType<typeof createUserDocumentWorkerModule> | undefined;

  async function startConsumer() {
    const next = createUserDocumentWorkerModule({
      db: pg.db,
      redis: redisConfig,
      subjectFactsRedis: redis,
      subjectAccessRepair: repair,
      logger,
      clock,
      config: { concurrency: 1, rebuildBatchSize: 3, backfillBatchSize: 1 },
    });
    module = next;
    stopExecutors.push(next.close);
    await next.startConsumers();
  }
  async function stopConsumer() {
    await module?.close();
    module = undefined;
  }
  async function converged() {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const postgres = await readiness.postgresGate.verify({ batchSize: 1 });
      const redis = await readiness.redisAccessGate.verify({ batchSize: 1 });
      if (postgres.status === "passed" && redis.status === "passed") return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("Profile maintenance did not converge through both full gates");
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
  function commandConfiguration(readiness: boolean) {
    return parseUserDocumentCommandEnv(commandEnvironment(readiness));
  }
  async function command(
    operation: "backfill" | "repair" | "verify-postgres" | "verify-redis",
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
  // Business variants use the same production composition and command operations,
  // while representative argv/output/exit and read-only checks still run a real CLI.
  async function run(
    operation: "backfill" | "repair" | "verify-postgres" | "verify-redis",
    expected: number | string,
    args: string[] = [],
  ) {
    const messages: string[] = [];
    const commandLogger = {
      debug: logger.debug.bind(logger),
      info(data: unknown) {
        messages.push(JSON.stringify(data));
      },
      warn: logger.warn.bind(logger),
      error: logger.error.bind(logger),
      child: logger.child.bind(logger),
    };
    const env = commandConfiguration(operation.startsWith("verify-"));
    const deadlineMs = 15_000;
    let exitCode = 0;
    if (operation === "verify-postgres" || operation === "verify-redis") {
      let composition: ReturnType<typeof createUserDocumentReadinessCommandComposition> | undefined;
      const report = await runMaintenanceCommandWithLifecycle({
        deadlineMs,
        async shutdown(reason) {
          await composition?.shutdown(reason);
        },
        async run(signal) {
          composition = createUserDocumentReadinessCommandComposition({
            databaseUrl: env.databaseUrl,
            buildBatchSize: env.userDocument.rebuildBatchSize,
            logger: commandLogger,
            deadlineMs,
            signal,
            ...(operation === "verify-redis" ? { redis: env.redis } : {}),
          });
          const { shutdown } = composition;
          stopExecutors.push(() => shutdown("test-cleanup"));
          const runGate =
            operation === "verify-postgres" ? runUserDocumentPostgresGateCommand : runUserDocumentRedisGateCommand;
          return await runGate({ verifier: composition, logger: commandLogger }, { batchSize: 1, signal });
        },
      });
      exitCode = userDocumentGateExitCode(report);
    } else {
      const options = operation === "repair" ? parseUserDocumentRepairArgs(args) : {};
      let composition: ReturnType<typeof createUserDocumentCommandComposition> | undefined;
      try {
        await runMaintenanceCommandWithLifecycle({
          deadlineMs,
          async shutdown(reason) {
            await composition?.shutdown(reason);
          },
          async run(signal) {
            composition = createUserDocumentCommandComposition({
              env,
              logger: commandLogger,
              deadlineMs,
              signal,
              limit: env.userDocument.backfillBatchSize,
            });
            const { shutdown } = composition;
            stopExecutors.push(() => shutdown("test-cleanup"));
            if (operation === "backfill") {
              if (!composition.maintenance) throw new Error("User Document maintenance is required");
              return await runUserDocumentBackfillCommand(
                { maintenance: composition.maintenance, logger: commandLogger, config: { batchSize: 1 } },
                signal,
              );
            }
            await composition.connect();
            const result = await composition.repair({ ...options, signal });
            if (result.subjectAccess.failed || result.transitionRecovery.failed) exitCode = 1;
            return result;
          },
        });
      } catch (error) {
        if (typeof expected !== "string") throw error;
        expect(error).toMatchObject({ message: expected });
        return { output: messages.join("\n") };
      }
    }
    if (typeof expected === "string") throw new Error(`Expected repair to fail with "${expected}"`);
    expect(exitCode).toBe(expected);
    return { output: messages.join("\n") };
  }
  async function completeGates(useCli = false) {
    for (const operation of ["verify-postgres", "verify-redis"] as const) {
      const result = await (useCli && operation === "verify-postgres" ? command : run)(operation, 0);
      expect(result.output).toContain('"status":"passed"');
      expect(result.output).toContain('"counts":{"users":5,"documents":5,"verifiedUsers":5');
    }
  }
  async function publicationInventory() {
    const [row] = await pg.sql`SELECT
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY user_id) FROM user_document t) AS profiles,
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY user_id) FROM user_document_rebuild_state t) AS rebuilds,
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM user_document_outbox t) AS outbox`;
    return row;
  }
  async function assertReadOnlyCompleteGates(useCli = false) {
    if (!module) throw new Error("Complete verification requires the controlled consumer to have converged");
    const before = await publicationInventory();
    const jobsBefore = await module.queue.getJobs();
    const cache = createSubjectFactsRedisCache(redis);
    const factsBefore = await Promise.all(subjects.map((subject) => cache.read(subject)));
    const barriersBefore = await bootstrap.inspectMany(subjects);
    await completeGates(useCli);
    const after = await publicationInventory();
    expect(after).toEqual(before);
    const jobsAfter = await module.queue.getJobs();
    expect(jobsAfter.map((job) => job.id).sort()).toEqual(jobsBefore.map((job) => job.id).sort());
    const factsAfter = await Promise.all(subjects.map((subject) => cache.read(subject)));
    expect(factsAfter).toEqual(factsBefore);
    const barriersAfter = await bootstrap.inspectMany(subjects);
    expect(barriersAfter).toEqual(barriersBefore);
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
    redis,
    subjects,
    command,
    run,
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
