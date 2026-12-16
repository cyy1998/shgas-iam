import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { createExclusiveRedisTestHarness } from "@iam/test-support/external-test-resources";
import { startWorker } from "../worker/support/worker-composition.fixture";
import { fixtureInput } from "./initialization/fixtures";
import { createOpsPostgresTestHarness } from "./support/postgres-test-harness";
import { runOpsCommand } from "./support/run-ops-command";

const redis = createExclusiveRedisTestHarness();

let harness: Awaited<ReturnType<typeof createOpsPostgresTestHarness>>;
let seedDir: string;
let validSeedFile: string;
beforeAll(async () => {
  harness = await createOpsPostgresTestHarness();
  seedDir = mkdtempSync(join(tmpdir(), "iam-seed-reset-integration-"));
  validSeedFile = join(seedDir, "valid-seed.json");
  writeFileSync(validSeedFile, JSON.stringify(fixtureInput().input));
  writeFileSync(join(seedDir, "invalid-seed.json"), JSON.stringify({ admin: {} }));
});
afterAll(async () => {
  await redis.close();
  if (harness) await harness.close();
  rmSync(seedDir, { recursive: true, force: true });
});
beforeEach(async () => {
  await harness.reset();
  await redis.reset();
});

function seedEnv() {
  return {
    ...process.env,
    IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON: JSON.stringify({ v1: "ab".repeat(32) }),
    IAM_OPS_DATABASE_URL: harness.databaseUrl,
    IAM_OPS_REDIS_URL: redis.url,
    IAM_OPS_PASSWORD_HASH_ROUNDS: "4",
    ...fixtureInput().secretEnvironment,
  };
}

async function seedApplicationRows() {
  await harness.sql`insert into client (client_code, client_name, client_secret, ext_attributes)
    values ('reset-marker', '重置标记', 'controlled-secret', '{}'::jsonb)`;
  await harness.sql`insert into position (post_code, post_name)
    values ('reset-position', '重置岗位')`;
}

async function applicationTableCounts() {
  const [row] = await harness.sql`select (select count(*)::int from client) as clients,
      (select count(*)::int from client_sso_secret where slot='current' and revoked_at is null and pepper_version='v1' and octet_length(digest)=32) as credentials,
      (select count(*)::int from position) as positions,
      (select count(*)::int from organization) as organizations,
      (select count(*)::int from "user") as users`;
  return row;
}

async function responsibilityTypes() {
  return [
    ...(await harness.sql`select code, assignment_cardinality from organization_responsibility_type order by code`),
  ];
}

test("缺少 --confirm 或 --input 以退出码 2 拒绝且不清库", async () => {
  await seedApplicationRows();
  const unconfirmed = await runOpsCommand({
    args: ["seed", "reset", "--input", validSeedFile],
    env: seedEnv(),
    expectedExitCode: 2,
  });
  expect(unconfirmed.output).toContain("--confirm");
  const withoutInput = await runOpsCommand({
    args: ["seed", "reset", "--confirm"],
    env: seedEnv(),
    expectedExitCode: 2,
  });
  expect(withoutInput.output).toContain("--input");
  expect(await applicationTableCounts()).toMatchObject({ clients: 1, positions: 1, organizations: 0, users: 0 });
}, 30_000);

test("种子文件不合法时退出码 2 且不清库（先校验再破坏）", async () => {
  await seedApplicationRows();
  const result = await runOpsCommand({
    args: ["seed", "reset", "--confirm", "--input", join(seedDir, "invalid-seed.json")],
    env: seedEnv(),
    expectedExitCode: 2,
  });
  expect(result.output).toContain("未通过校验");
  expect(await applicationTableCounts()).toMatchObject({ clients: 1, positions: 1 });
}, 30_000);

test("重导运行配置（Redis）缺失时退出码 2 且不清库", async () => {
  await seedApplicationRows();
  const { IAM_OPS_REDIS_URL, ...withoutRedis } = seedEnv();
  const result = await runOpsCommand({
    args: ["seed", "reset", "--confirm", "--input", validSeedFile],
    env: withoutRedis,
    expectedExitCode: 2,
  });
  expect(result.output).toContain("拒绝清库");
  expect(await applicationTableCounts()).toMatchObject({ clients: 1, positions: 1 });
}, 30_000);

test.each([
  ["IAM_OPS_PASSWORD_HASH_ROUNDS", "3"],
  ["IAM_OPS_USER_DOCUMENT_BACKFILL_BATCH_SIZE", "bad"],
  ["IAM_OPS_ORGANIZATION_DOCUMENT_QUEUE_PREFIX", "invalid"],
  ["IAM_INITIAL_ADMIN_PASSWORD", ""],
])("非法 %s 在清库前拒绝", async (key, value) => {
  await seedApplicationRows();
  await runOpsCommand({
    args: ["seed", "reset", "--confirm", "--input", validSeedFile],
    env: { ...seedEnv(), [key]: value },
    expectedExitCode: 2,
  });
  expect(await applicationTableCounts()).toMatchObject({ clients: 1, positions: 1 });
});

test("恢复默认配置失败时一并回滚 TRUNCATE", async () => {
  await seedApplicationRows();
  await harness.sql`alter table system_config_section add constraint fail_default check (section_key <> 'session')`;
  try {
    await runOpsCommand({
      args: ["seed", "reset", "--confirm", "--input", validSeedFile],
      env: seedEnv(),
      expectedExitCode: 1,
    });
    expect(await applicationTableCounts()).toMatchObject({ clients: 1, positions: 1 });
  } finally {
    await harness.sql`alter table system_config_section drop constraint fail_default`;
  }
}, 30_000);

test("在生产镜像默认 NODE_ENV 下重置、恢复迁移预置数据并等待真实 Worker 完成双核验", async () => {
  await seedApplicationRows();
  const [ledger] = await harness.sql`select count(*)::int as total from drizzle.__drizzle_migrations`;
  const worker = await startWorker({
    NODE_ENV: "test",
    IAM_WORKER_DATABASE_URL: harness.databaseUrl,
    IAM_WORKER_REDIS_URL: redis.url,
    IAM_WORKER_ENABLED_MODULES: "user-document,organization-document",
    IAM_WORKER_USER_DOCUMENT_REPAIR_ENABLED: "false",
    IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_ENABLED: "false",
  });
  try {
    const result = await runOpsCommand({
      args: ["seed", "reset", "--confirm", "--input", validSeedFile, "--deadline-ms", "20000"],
      env: { ...seedEnv(), NODE_ENV: "production" },
    });
    expect(result.output).toContain("IAM application data truncated");
    expect(result.output).toContain("User Document PostgreSQL gate completed");
    expect(result.output).toContain("Organization document full verification completed");
    expect(result.output).toContain("IAM seed initialization completed");
    expect(await applicationTableCounts()).toEqual({
      clients: 3,
      credentials: 3,
      positions: 1,
      organizations: 1,
      users: 1,
    });
    expect(await responsibilityTypes()).toEqual([
      { code: "head", assignment_cardinality: "single" },
      { code: "supervising", assignment_cardinality: "multiple" },
    ]);
    const sections = await harness.sql`select section_key, value, version::int from system_config_section`;
    expect(sections).toHaveLength(6);
    expect(Object.fromEntries(sections.map(({ section_key, value }) => [section_key, value]))).toEqual(
      SYSTEM_CONFIG_DEFAULTS,
    );
    expect(sections.every(({ version }) => version === 1)).toBe(true);
    const [after] = await harness.sql`select count(*)::int as total from drizzle.__drizzle_migrations`;
    expect(after).toEqual(ledger);
    const repeated = await runOpsCommand({
      args: ["seed", "init", "--input", validSeedFile, "--deadline-ms", "20000"],
      env: seedEnv(),
    });
    expect(repeated.output).toContain("IAM seed initialization completed");
    expect(await applicationTableCounts()).toEqual({
      clients: 3,
      credentials: 3,
      positions: 1,
      organizations: 1,
      users: 1,
    });
  } finally {
    await worker.stop();
  }
}, 60_000);
