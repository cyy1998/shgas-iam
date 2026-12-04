import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  createOrganizationDocumentQueryRepository,
  createOrganizationDocumentQueryService,
} from "@backend/documents/core/organization";
import {
  createOrganizationDocumentVerifier,
  ORGANIZATION_DOCUMENT_QUEUE_NAME,
} from "@backend/documents/core/organization/worker";
import { createJobQueue, DEFAULT_QUEUE_PREFIX } from "@backend/documents/jobs";
import { createOrganizationDocumentWorkerModule } from "@backend/documents/jobs/documents/organization";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { redisUrlString } from "@backend/platform/runtime/redis/config";
import { OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { requireDedicatedRedisTestUrl, resetRedisTestDatabase } from "@iam/test-support/external-test-resources";
import Redis from "ioredis";
import { createOpsPostgresTestHarness } from "../support/postgres-test-harness";
import { runOpsCommand } from "../support/run-ops-command";
import { createOrganizationFixtureRuntime } from "./organization-worker-runtime";

let stopExecutors: Array<() => Promise<void> | void>;
beforeEach(() => {
  stopExecutors = [];
});
afterEach(async () => {
  if (stopExecutors.length) await resetRedisTestDatabase(stopExecutors);
});

test("first build and incompatible schema recovery require a fresh full verification while other read models remain independent", async () => {
  const harness = await createOpsPostgresTestHarness();
  stopExecutors.push(harness.close);
  const redisUrl = requireDedicatedRedisTestUrl();
  const redis = redisUrlString().parse(redisUrl);
  const observer = new Redis(redisUrl);
  stopExecutors.push(async () => {
    try {
      await observer.quit();
    } finally {
      observer.disconnect();
    }
  });
  const prefix = DEFAULT_QUEUE_PREFIX;
  const queue = createJobQueue({ name: ORGANIZATION_DOCUMENT_QUEUE_NAME, redis, prefix });
  stopExecutors.push(() => queue.close());
  const sentinel = `iam:test:organization-maintenance:${randomUUID()}:unrelated`;
  const search = createOrganizationDocumentQueryService({
    repository: createOrganizationDocumentQueryRepository(harness.db),
  });
  const verifier = createOrganizationDocumentVerifier({ db: harness.db });
  const runtime = createOrganizationFixtureRuntime(
    {
      NODE_ENV: "test",
      IAM_OPS_DATABASE_URL: harness.databaseUrl,
      IAM_OPS_REDIS_URL: requireDedicatedRedisTestUrl(),
    },
    createLogger({ nodeEnv: "test", logLevel: "silent", logFormat: "json", sourceApp: LoggerSourceApp.Ops }),
  );
  stopExecutors.push(async () => {
    try {
      await runtime.redis.quit();
    } finally {
      runtime.redis.disconnect();
    }
  });
  const createModule = () => {
    const module = createOrganizationDocumentWorkerModule({
      db: harness.db,
      redis: runtime.config.redis,
      config: runtime.config.organizationDocument,
      clock: runtime.clock,
      logger: runtime.logger,
    });
    stopExecutors.push(module.close);
    return module;
  };
  let module = createModule();
  await observer.set(sentinel, "non-target-state");
  await harness.sql`INSERT INTO organization (id,org_code,org_name,parent_id,path,level,org_type,status,is_delete)
      VALUES (1,'ROOT','Root',-1,'/1',1,${OrganizationType.Department},${OrganizationStatus.Enable},false),
        (2,'CHILD','Child',1,'/1/2',2,${OrganizationType.Department},${OrganizationStatus.Disable},false),
        (3,'DELETED','Deleted',-1,'/3',1,${OrganizationType.Department},${OrganizationStatus.Disable},true)`;
  await harness.sql`INSERT INTO organization_closure (ancestor_id,descendant_id,depth) VALUES (1,1,0),(1,2,1),(2,2,0),(3,3,0)`;
  // Organization maintenance has no authority over this independent Profile schema or pending work.
  await harness.sql`INSERT INTO user_document (user_id,subject_identifier,schema_version,source_version,published_at,search_visible)
      VALUES (9001,${randomUUID()},99,7,NOW(),false)`;
  await harness.sql`INSERT INTO user_document_rebuild_state (user_id,version,status) VALUES (9001,7,'pending')`;
  const nonTargetBefore = await nonTarget();
  const missing = await command("verify", 1);
  expect(missing.output).toContain('"code":"missing-document"');
  const backfill = await command("backfill", 0, ["--batch-size", "1"]);
  expect(backfill.output).toContain('"publication":"not-verified"');
  const beforeConsumption = await command("verify", 1);
  expect(beforeConsumption.output).toContain('"code":"unprocessed-outbox"');
  await module.startConsumers();
  await converged();
  const firstPassed = await command("verify", 0);
  expect(firstPassed.output).toContain('"status":"passed"');
  expect(firstPassed.output).toContain('"tombstones":1');
  const beforeUpgradeVersions = await harness.sql<
    { organization_id: number; source_version: string }[]
  >`SELECT organization_id,source_version FROM organization_document ORDER BY organization_id`;

  // Stop the prior publisher before replacing incompatible documents in the maintenance window.
  await module.close();
  await harness.sql`UPDATE organization_document SET schema_version=1 WHERE organization_id IN (1,2)`;
  await harness.sql`UPDATE organization SET org_name='Upgraded root', is_virtual=true WHERE id=1`;
  await harness.sql`UPDATE organization SET status=${OrganizationStatus.Pause} WHERE id=2`;
  const { items: oldSchemaResults } = await search.search({
    filter: { exists: { path: "path", where: { field: "code", op: "eq", value: "ROOT" } } },
    select: ["code", "name", "type", "status", "level", "isVirtual", "isEntity", "path"],
  });
  expect(oldSchemaResults).toEqual([]);
  const incompatible = await command("verify", 1);
  expect(incompatible.output).toContain('"code":"schema-mismatch"');
  module = createModule();
  await command("backfill", 0, ["--batch-size", "1"]);
  const stillMaintaining = await command("verify", 1);
  expect(stillMaintaining.output).toContain('"code":"unprocessed-outbox"');
  const repaired = await command("repair", 0, ["--limit", "10"]);
  expect(repaired.output).toContain('"publication":"not-verified"');
  await module.startConsumers();
  await converged();
  const recovered = await command("verify", 0);
  expect(recovered.output).toContain('"status":"passed"');
  const recoveredVersions = await harness.sql<
    { organization_id: number; source_version: string; version: string; status: string }[]
  >`SELECT document.organization_id,document.source_version,dirty.version,dirty.status
      FROM organization_document document JOIN organization_document_rebuild_state dirty USING (organization_id) ORDER BY organization_id`;
  expect(recoveredVersions).toHaveLength(3);
  for (const row of recoveredVersions) {
    const previous = beforeUpgradeVersions.find((version) => version.organization_id === row.organization_id);
    if (!previous) throw new Error("Upgrade lost a source organization");
    expect(BigInt(row.source_version) > BigInt(previous.source_version)).toBe(true);
    expect(row.source_version).toBe(row.version);
    expect(row.status).toBe("processed");
  }
  const { items: documents } = await search.search({
    filter: { exists: { path: "path", where: { field: "code", op: "eq", value: "ROOT" } } },
    select: ["code", "name", "type", "status", "level", "isVirtual", "isEntity", "path"],
  });
  expect(documents.map((document) => document.code)).toEqual(["ROOT", "CHILD"]);
  expect(documents[0]).toMatchObject({ name: "Upgraded root", isVirtual: true });
  expect(documents[1]).toMatchObject({
    status: OrganizationStatus.Pause,
    path: [
      { code: "ROOT", name: "Upgraded root", level: 1, distanceToTarget: 1 },
      { code: "CHILD", name: "Child", level: 2, distanceToTarget: 0 },
    ],
  });
  const repeatedRepair = await command("repair", 0, ["--limit", "10"]);
  expect(repeatedRepair.output).toContain('"enqueued":0');
  await module.close();
  const jobsBefore = await queue.getJobs();
  const finalVerification = await command("verify", 0);
  const jobsAfter = await queue.getJobs();
  expect(finalVerification.output).toContain('"status":"passed"');
  expect(jobsAfter.map((job) => job.id).sort()).toEqual(jobsBefore.map((job) => job.id).sort());
  const nonTargetAfter = await nonTarget();
  expect(nonTargetAfter).toEqual(nonTargetBefore);
  const sentinelAfter = await observer.get(sentinel);
  expect(sentinelAfter).toBe("non-target-state");
  async function nonTarget() {
    const [row] = await harness.sql`SELECT
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY user_id) FROM user_document t) AS profile,
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY user_id) FROM user_document_rebuild_state t) AS dirty`;
    return row;
  }
  async function converged() {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const report = await verifier.verify();
      if (report.status === "passed") return report;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("Organization maintenance did not pass complete verification");
  }
  async function command(operation: "backfill" | "repair" | "verify", expectedExitCode: number, args: string[] = []) {
    const pending = runOpsCommand({
      args: ["organization-document", operation, ...args],
      env: {
        ...process.env,
        NODE_ENV: "test",
        IAM_OPS_DATABASE_URL: harness.databaseUrl,
        IAM_OPS_REDIS_URL: requireDedicatedRedisTestUrl(),
        IAM_OPS_ORGANIZATION_DOCUMENT_QUEUE_PREFIX: prefix,
        IAM_OPS_LOG_LEVEL: "info",
        IAM_OPS_LOG_FORMAT: "json",
        FORCE_COLOR: "0",
        NO_COLOR: "1",
      },
      expectedExitCode,
    });
    stopExecutors.push(async () => {
      await pending;
    });
    void pending.catch(() => {});
    return await pending;
  }
}, 60_000);
