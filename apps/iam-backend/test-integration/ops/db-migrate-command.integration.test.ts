import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { createEmptyPostgresTestHarness } from "@iam/test-support/postgres-test-harness";
import { runOpsCommand } from "./support/run-ops-command";

/** 经正式 `ops db migrate` 命令路径执行编程式迁移（与镜像内 /opt/shgas-iam/ops 一致）。 */
const migrationsFolder = fileURLToPath(new URL("../../src/platform/db/migrations/", import.meta.url));

test("ops db migrate 对真实空库前向迁移并幂等重跑", async () => {
  const { databaseUrl, sql, close } = await createEmptyPostgresTestHarness({
    environment: process.env,
    name: "IAM_TEST_POSTGRES_URL",
  });
  try {
    const env = { ...process.env, IAM_OPS_DATABASE_URL: databaseUrl, IAM_OPS_MIGRATIONS_FOLDER: migrationsFolder };
    const first = await runOpsCommand({ args: ["db", "migrate"], env });
    expect(first.output).toContain("IAM database migrations applied");
    const journal = [...(await sql`select count(*)::int as total from drizzle.__drizzle_migrations`)];
    const migrations = readdirSync(migrationsFolder, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    expect(journal[0]?.total).toBe(migrations.length);
    const repeated = await runOpsCommand({ args: ["db", "migrate"], env });
    expect(repeated.exitCode).toBe(0);
    const after = [...(await sql`select count(*)::int as total from drizzle.__drizzle_migrations`)];
    expect(after[0]?.total).toBe(journal[0]?.total);
  } finally {
    await close();
  }
}, 60_000);

test("ops db migrate 缺少迁移目录配置时失败", async () => {
  const { databaseUrl, close } = await createEmptyPostgresTestHarness({
    environment: process.env,
    name: "IAM_TEST_POSTGRES_URL",
  });
  try {
    const result = await runOpsCommand({
      args: ["db", "migrate"],
      env: { ...process.env, IAM_OPS_DATABASE_URL: databaseUrl, IAM_OPS_MIGRATIONS_FOLDER: undefined },
      expectedExitCode: 1,
    });
    expect(result.output).toContain("Database migration failed");
  } finally {
    await close();
  }
}, 30_000);

test("迁移目录为空或不含 migration.sql 时在连接数据库前拒绝", async () => {
  const { databaseUrl, sql, close } = await createEmptyPostgresTestHarness({
    environment: process.env,
    name: "IAM_TEST_POSTGRES_URL",
  });
  const emptyDir = mkdtempSync(join(tmpdir(), "iam-migrate-empty-"));
  const noSqlDir = mkdtempSync(join(tmpdir(), "iam-migrate-nosql-"));
  try {
    mkdirSync(join(noSqlDir, "0001_not_a_migration"), { recursive: true });
    writeFileSync(join(noSqlDir, "0001_not_a_migration", "notes.txt"), "not a migration");
    for (const folder of [emptyDir, noSqlDir]) {
      const result = await runOpsCommand({
        args: ["db", "migrate"],
        env: { ...process.env, IAM_OPS_DATABASE_URL: databaseUrl, IAM_OPS_MIGRATIONS_FOLDER: folder },
        expectedExitCode: 1,
      });
      expect(result.output).toContain("Database migration failed");
      expect(result.output).not.toContain("IAM database migrations applied");
    }
    // 未建立任何迁移账本：部署门禁没有被空目录无声越过。
    const journal = [
      ...(await sql`select count(*)::int as total from information_schema.tables where table_schema = 'drizzle'`),
    ];
    expect(journal[0]?.total).toBe(0);
  } finally {
    await close();
    rmSync(emptyDir, { recursive: true, force: true });
    rmSync(noSqlDir, { recursive: true, force: true });
  }
}, 30_000);

test("迁移中的 SIGTERM 取消服务器语句并回滚尚未提交的迁移", async () => {
  const db = await createEmptyPostgresTestHarness({ environment: process.env, name: "IAM_TEST_POSTGRES_URL" });
  const root = mkdtempSync(join(tmpdir(), "iam-migrate-cancel-"));
  try {
    const dir = join(root, "20261201000000_cancel");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "migration.sql"),
      "create table public.cancel_marker (id int);\n--> statement-breakpoint\nselect pg_sleep(20);",
    );
    const result = await runOpsCommand(
      {
        args: ["db", "migrate"],
        env: { IAM_OPS_DATABASE_URL: db.databaseUrl, IAM_OPS_MIGRATIONS_FOLDER: root },
        expectedExitCode: 143,
      },
      async (signal) => {
        for (;;) {
          signal.throwIfAborted();
          const [active] = await db.sql`select pid from pg_stat_activity where datname=current_database()
          and application_name like 'iam-db-migrate-%' and wait_event='PgSleep'`;
          if (active) return;
          await Bun.sleep(20);
        }
      },
    );
    expect(result.output).not.toContain("IAM database migrations applied");
    const [marker] = await db.sql`select to_regclass('public.cancel_marker') as name`;
    expect(marker?.name).toBeNull();
    const active = await db.sql`select pid from pg_stat_activity where datname=current_database()
      and application_name like 'iam-db-migrate-%' and state='active'`;
    expect(active).toHaveLength(0);
  } finally {
    await db.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
