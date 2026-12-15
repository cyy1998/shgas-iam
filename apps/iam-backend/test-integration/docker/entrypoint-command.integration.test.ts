import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createEmptyPostgresTestHarness } from "@iam/test-support/postgres-test-harness";

const image = mkdtempSync(join(tmpdir(), "iam ops image "));
const source = resolve(import.meta.dirname, "../../../../docker/entrypoint");

beforeAll(() => {
  for (const file of ["entrypoint.mjs", "ops", "secrets.mjs"]) {
    copyFileSync(join(source, file), join(image, file));
  }
  mkdirSync(join(image, "dist/ops"), { recursive: true });
  const entry = new URL("../../src/entry/ops.ts", import.meta.url);
  writeFileSync(join(image, "dist/ops/index.js"), `await import(${JSON.stringify(entry.href)});`);
  symlinkSync(resolve(import.meta.dirname, "../../src/platform/db/migrations"), join(image, "migrations"), "dir");
  writeFileSync(join(image, ".env"), "IAM_OPS_MIGRATIONS_FOLDER=/unexpected\n");
});

afterAll(() => rmSync(image, { recursive: true, force: true }));

const entrypoint = [process.execPath, "--no-env-file", join(image, "entrypoint.mjs")];
const shim = ["sh", join(image, "ops")];

function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = Bun.spawnSync(args, {
    cwd: image,
    env: { PATH: process.env.PATH, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
}

test("入口拒绝未知角色，ops 包装脚本透传带空格的选项和退出码", () => {
  expect(run([...entrypoint, "constructor"]).code).toBe(2);
  const help = run([...shim, "client", "add-callback", "--help"]);
  expect(help.code).toBe(0);
  expect(help.output).toContain("iam-ops client add-callback");
  const unconfirmed = run([...shim, "seed", "reset", "--input", "seed data.json"]);
  expect(unconfirmed.code).toBe(2);
  expect(unconfirmed.output).toContain("--confirm");
}, 30_000);

test("标准入口与两行 ops 脚本读取同一密码文件，默认运行镜像附带的迁移", async () => {
  const db = await createEmptyPostgresTestHarness({ environment: process.env, name: "IAM_TEST_POSTGRES_URL" });
  try {
    const url = new URL(db.databaseUrl);
    const secret = join(image, "db password");
    writeFileSync(secret, `${decodeURIComponent(url.password)}\r\n`);
    const env = {
      IAM_DB_HOST: url.hostname,
      IAM_DB_PORT: url.port || "5432",
      IAM_DB_USER: decodeURIComponent(url.username),
      IAM_DB_NAME: url.pathname.slice(1),
      IAM_DB_PASSWORD_FILE: secret,
    };
    for (const launch of [[...entrypoint, "ops"], shim]) {
      const result = run([...launch, "db", "migrate"], env);
      expect(result).toMatchObject({ code: 0 });
      expect(result.output).toContain("IAM database migrations applied");
      const [ledger] = await db.sql`select count(*)::int as total from drizzle.__drizzle_migrations`;
      expect(ledger?.total).toBeGreaterThan(0);
    }
    const override = run([...shim, "db", "migrate"], { ...env, IAM_OPS_MIGRATIONS_FOLDER: join(image, "missing") });
    expect(override.code).toBe(1);
    expect(override.output).not.toContain(db.databaseUrl);
  } finally {
    await db.close();
  }
}, 60_000);
