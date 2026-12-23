import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { createOrganizationDocumentQuery } from "@backend/documents/core/organization";
import { OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { resetRedisTestDatabase } from "@iam/test-support/external-test-resources";
import { createOpsDocumentWorker } from "../support/document-worker";
import { createOpsPostgresTestHarness } from "../support/postgres-test-harness";
import { runOpsCommand } from "../support/run-ops-command";

let harness: Awaited<ReturnType<typeof createOpsPostgresTestHarness>>;
let stopExecutors: Array<() => Promise<void> | void>;
beforeAll(async () => {
  harness = await createOpsPostgresTestHarness();
});
afterAll(async () => {
  await harness?.close();
});
beforeEach(async () => {
  stopExecutors = [];
  await harness.reset();
  await harness.sql`INSERT INTO organization (id, org_code, org_name, parent_id, path, level, org_type, status)
    VALUES (1, 'ROOT', 'Root', -1, '/1', 1, ${OrganizationType.Department}, ${OrganizationStatus.Pause}),
      (2, 'CHILD', 'Child', 1, '/1/2', 2, ${OrganizationType.Department}, ${OrganizationStatus.Disable})`;
  await harness.sql`INSERT INTO organization_closure (ancestor_id, descendant_id, depth) VALUES (1,1,0), (1,2,1), (2,2,0)`;
});
afterEach(async () => {
  if (stopExecutors.length) await resetRedisTestDatabase(stopExecutors);
});

test("organization backfill uses the normal consumer to publish complete documents without users or cache state", async () => {
  const worker = await createOpsDocumentWorker(harness, stopExecutors);
  const search = createOrganizationDocumentQuery(harness.db);
  const result = await runBackfillCLI();
  const { items: beforeConsumption } = await search.search({
    filter: { field: "code", op: "eq", value: "CHILD" },
    select: ["code", "name", "type", "status", "level", "isVirtual", "isEntity", "path"],
  });
  expect(result.output).toContain('"registered":2');
  expect(result.output).toContain('"enqueued":2');
  expect(result.output).toContain('"publication":"not-verified"');
  expect(beforeConsumption).toEqual([]);
  await worker.startConsumers("organization");
  const published = await waitForPublishedChild(search);
  expect(published).toEqual([
    {
      code: "CHILD",
      name: "Child",
      type: OrganizationType.Department,
      status: OrganizationStatus.Disable,
      level: 2,
      isVirtual: false,
      isEntity: false,
      path: [
        { code: "ROOT", name: "Root", type: OrganizationType.Department, level: 1, distanceToTarget: 1 },
        { code: "CHILD", name: "Child", type: OrganizationType.Department, level: 2, distanceToTarget: 0 },
      ],
    },
  ]);
}, 15_000);

test("an enqueue error rolls back the page's document registration", async () => {
  const jobsBefore = await harness.sql`SELECT id FROM pgboss.job WHERE name='organization-rebuild' ORDER BY id`;
  await harness.sql`CREATE FUNCTION reject_rebuild() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'controlled enqueue failure'; END $$`;
  try {
    await harness.sql`CREATE TRIGGER reject_rebuild BEFORE INSERT ON pgboss.job
      FOR EACH ROW WHEN (NEW.name = 'organization-rebuild') EXECUTE FUNCTION reject_rebuild()`;
    const result = await runBackfillCLI(1);
    expect(result.output).not.toContain('"publication":"not-verified"');
    expect(await harness.sql`SELECT organization_id FROM organization_document`).toHaveLength(0);
    const jobsAfter = await harness.sql`SELECT id FROM pgboss.job WHERE name='organization-rebuild' ORDER BY id`;
    expect([...jobsAfter]).toEqual([...jobsBefore]);
  } finally {
    await harness.sql`DROP TRIGGER IF EXISTS reject_rebuild ON pgboss.job`;
    await harness.sql`DROP FUNCTION reject_rebuild()`;
  }
  expect((await runBackfillCLI()).output).toContain('"registered":2');
}, 15_000);

async function waitForPublishedChild(search: ReturnType<typeof createOrganizationDocumentQuery>) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const { items: documents } = await search.search({
      filter: { field: "code", op: "eq", value: "CHILD" },
      select: ["code", "name", "type", "status", "level", "isVirtual", "isEntity", "path"],
    });
    if (documents.length) return documents;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Organization consumer did not publish the child document");
}

async function runBackfillCLI(expectedExitCode = 0) {
  const pending = runOpsCommand({
    args: ["organization-document", "backfill", "--batch-size", "1"],
    env: {
      ...process.env,
      NODE_ENV: "test",
      IAM_OPS_DATABASE_URL: harness.databaseUrl,
      IAM_OPS_REDIS_URL: "redis://127.0.0.1:1/15",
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
