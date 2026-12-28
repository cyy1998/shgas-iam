import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { hashClientSsoSecret } from "@backend/platform/runtime/client-sso-secret";
import { runOwnedCommand } from "@iam/test-support/owned-command";
import { createEmptyPostgresTestHarness } from "@iam/test-support/postgres-test-harness";
import { migrateThrough, migrationJournal, migrationsFolder } from "../db/support/migration-fixture";
import { runOpsCommand } from "./support/run-ops-command";

const backendRoot = fileURLToPath(new URL("../../", import.meta.url));

for (const command of [["src/entry/ops.ts", "db", "migrate"], ["scripts/migrate.ts"]]) {
  test(`${command.join(" ")} 校验存量 SSO 密钥的 pepper，失败可重试且不输出密钥`, async () => {
    const { sql, databaseUrl, close } = await createEmptyPostgresTestHarness();
    try {
      await migrateThrough(sql, "20261216074222_oidc_backchannel_logout_foundations");
      const secret = "legacy-tender-fixture";
      const pepper = Buffer.alloc(32, 0xcd);
      const [legacy] =
        await sql`INSERT INTO client (client_code, client_name, client_secret, ext_attributes, sso_secret, sso_credential_id, sso_secret_updated_at)
        VALUES ('tender', 'Tender', 'internal', '{}', ${secret}, gen_random_uuid(), '2026-12-01 00:00:00.123456Z')
        RETURNING sso_credential_id AS id, sso_secret_updated_at::text AS created`;
      const before = await migrationJournal(sql);
      const expected = hashClientSsoSecret(
        { peppers: new Map([["v2", pepper]]), activeKeyVersion: "v2" },
        "tender",
        secret,
      );
      async function migrate(json: string, version: string) {
        const result = await runOwnedCommand({
          executable: "bun",
          args: ["--no-env-file", ...command],
          cwd: backendRoot,
          env: {
            PATH: process.env.PATH,
            ...(command[0] === "scripts/migrate.ts"
              ? { DATABASE_URL: databaseUrl }
              : { IAM_OPS_DATABASE_URL: databaseUrl, IAM_OPS_MIGRATIONS_FOLDER: migrationsFolder }),
            IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON: json,
            IAM_OPS_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION: version,
          },
        });
        for (const value of [secret, pepper.toString("hex"), expected.digest.toString("hex")]) {
          expect(result.output).not.toContain(value);
        }
        return result;
      }
      const json = JSON.stringify({ v2: pepper.toString("hex") });
      const missing = await migrate("", "v1");
      expect(missing.exitCode).toBe(1);
      expect(missing.output).toContain("IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON");
      const invalid = await migrate(json, "v1");
      expect(invalid.exitCode).toBe(1);
      expect(invalid.output).toContain("IAM_OPS_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION");
      expect(await migrationJournal(sql)).toEqual(before);

      expect((await migrate(json, "v2")).exitCode).toBe(0);
      const [slot] =
        await sql`SELECT credential_id AS id, created_at::text AS created, digest, pepper_version AS "pepperVersion"
        FROM client_sso_secret WHERE client_code='tender' AND slot='current'`;
      expect(slot).toEqual({ ...legacy, ...expected });
      await sql`DELETE FROM client_sso_secret`;
      expect((await migrate("", "v1")).exitCode).toBe(0);
      expect(await sql`SELECT * FROM client_sso_secret`).toHaveLength(0);
    } finally {
      await close();
    }
  }, 30_000);
}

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
