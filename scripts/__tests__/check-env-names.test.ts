import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeRepositoryEnvNames } from "../check-env-names.ts";

const repository = join(import.meta.dirname, "../..");
const source = "apps/iam-backend/src/directory/initialization/source.ts";
const auth = "apps/iam-backend/src/surfaces/auth/env.ts";
const ops = "apps/iam-backend/src/surfaces/ops/env.ts";
const files = globSync(
  [
    "package.json",
    "pnpm-workspace.yaml",
    "apps/*/package.json",
    "apps/*/Dockerfile",
    "apps/*/.env.example",
    "apps/iam-backend/env/*/.env.example",
    "apps/iam-backend/src/surfaces/*/env.ts",
    "apps/gateway/src/platform/env.ts",
    source,
    "docker/compose.*.yaml",
    "e2e/system/docker-compose.e2e*.yml",
    ".github/actions/setup-workspace/action.yml",
    ".github/workflows/ci.yml",
    "Dockerfile.deps",
    ".gitea/workflows/ci.yaml",
  ],
  { cwd: repository },
);

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "iam-env-guard-"));
  for (const path of files) cpSync(join(repository, path), join(root, path));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function replace(file: string, before: string | RegExp, after: string) {
  const path = join(root, file);
  const text = readFileSync(path, "utf8");
  const updated = text.replace(before, after);
  expect(updated).not.toBe(text);
  writeFileSync(path, updated);
}

function messages() {
  return analyzeRepositoryEnvNames(root)
    .map(({ file, message }) => `${file} ${message}`)
    .join("\n");
}

test("accepts all roles, spread Ops schemas, inherited Compose commands and build-context aliases", () => {
  expect(analyzeRepositoryEnvNames(root)).toEqual([]);
});

test("checks composite targets and companions in both directions, including Ops and gateway Redis", () => {
  replace(auth, "IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION:", "IAM_AUTH_API_OTHER_VERSION:");
  replace(auth, "IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON:", "IAM_AUTH_API_EXTRA_JWK_JSON:");
  replace(ops, "IAM_OPS_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION:", "IAM_OPS_OTHER_VERSION:");
  replace(ops, "IAM_OPS_REDIS_URL:", "IAM_OPS_CACHE:");
  replace(ops, "IAM_OPS_MIGRATIONS_FOLDER:", "IAM_OPS_OTHER_FOLDER:");
  replace("apps/gateway/src/platform/env.ts", "IAM_GATEWAY_DATABASE_URL:", "IAM_GATEWAY_REDIS_URL:");
  const errors = messages();
  expect(errors).toContain("IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION required");
  expect(errors).toContain("IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON required");
  expect(errors).toContain("IAM_AUTH_API_EXTRA_JWK_JSON is not covered");
  expect(errors).toContain("IAM_OPS_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION required");
  expect(errors).toContain("ops Redis flag disagrees");
  expect(errors).toContain("IAM_OPS_MIGRATIONS_FOLDER required");
  expect(errors).toContain("gateway Redis flag disagrees");
  expect(errors).toContain("IAM_GATEWAY_DATABASE_URL required");
});

test("rejects raw *_FILE declarations, shadowed and unprefixed secrets and lost seed inputs", () => {
  replace(
    auth,
    "IAM_AUTH_API_SMS_SIGNATURE_KEY:",
    "IAM_AUTH_API_SIG_FILE: z.string(), IAM_DB_PASSWORD: z.string(), BAD_SECRET:",
  );
  replace(source, "IAM_INITIAL_ADMIN_PASSWORD", "INITIAL_ADMIN_PASSWORD");
  const errors = messages();
  expect(errors).toContain("IAM_AUTH_API_SIG_FILE must be handled by the entrypoint");
  expect(errors).toContain("IAM_DB_PASSWORD cannot be loaded");
  expect(errors).toContain("BAD_SECRET cannot be loaded");
  expect(errors).toContain("expected 7 IAM_INITIAL_* secrets, found 6");
});

test("rejects entrypoint role, prefix and bundle drift against the audit and schemas", () => {
  for (const path of [
    "scripts/check-env-names.ts",
    "scripts/entrypoint-audit.ts",
    "scripts/workspace-graph.ts",
    "docker/entrypoint/secrets.mjs",
  ]) {
    cpSync(join(repository, path), join(root, path));
  }
  replace("docker/entrypoint/secrets.mjs", "dist/worker/index.js", "dist/admin/index.js");
  replace("docker/entrypoint/secrets.mjs", 'envPrefix: "IAM_GATEWAY_"', 'envPrefix: "IAM_OTHER_"');
  replace("scripts/entrypoint-audit.ts", "  integration: {", "  other: {");
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "scripts/check-env-names.ts"], {
    cwd: root,
    env: { ...process.env, NODE_PATH: join(repository, "node_modules") },
  });
  expect(result.exitCode).toBe(1);
  const errors = result.stderr.toString();
  expect(errors).toContain("worker must match entrypoint-audit");
  expect(errors).toContain("gateway must use IAM_GATEWAY_");
  expect(errors).toContain("integration must be registered");
  expect(errors).toContain("other must be registered");
});

test("blocks legacy paths, wrong roles, missing commands and loss of the ops shim", () => {
  replace("docker/compose.dev.yaml", 'command: ["auth"]', 'command: ["dist/auth/index.js"]');
  replace("docker/compose.prod.apps.yaml", 'command: ["sso"]', 'command: ["admin"]');
  replace("e2e/system/docker-compose.e2e.yml", 'command: ["worker"]', "");
  replace("docker/compose.prod.ops.yaml", "/opt/shgas-iam/ops", "bun");
  const errors = messages();
  expect(errors).toContain("auth-api must use the canonical entrypoint");
  expect(errors).toContain("sso-api-internal must use the canonical entrypoint");
  expect(errors).toContain("worker must use the canonical entrypoint");
  expect(errors).toContain("ops must use /opt/shgas-iam/ops");
});

test("checks toolchain pins in manifests, both sides of image translations and offline CI files", () => {
  replace("package.json", /pnpm@[\d.]+/u, "pnpm@1.0.0");
  replace(
    "apps/iam-backend/package.json",
    /"name": "bun",\s*"version": "[\d.]+"/u,
    '"name": "bun", "version": "0.0.1"',
  );
  replace(".github/actions/setup-workspace/action.yml", /node-version: "[\d.]+"/u, 'node-version: "0.0.2"');
  replace(".github/workflows/ci.yml", /bun-version: "[\d.]+"/u, 'bun-version: "0.0.3"');
  replace("apps/admin/Dockerfile", /nginx:[\d.]+/u, "nginx:0.0.4");
  replace("e2e/system/docker-compose.e2e.gha-cache.yml", /library\/node:[\d.]+/u, "library/node:0.0.5");
  replace("docker/compose.prod.apps.yaml", /oven\/bun:[\d.]+/u, "oven/bun:0.0.6");
  replace("docker/compose.dev.yaml", /node:[\d.]+/u, "node:0.0.7");
  replace("Dockerfile.deps", /pnpm@[\d.]+/u, "pnpm@0.0.8");
  replace(".gitea/workflows/ci.yaml", /upstream-bun-alpine:[\d.]+/u, "upstream-bun-alpine:0.0.9");
  const errors = messages();
  expect(errors).toContain("package.json expected pnpm");
  expect(errors).toContain("apps/iam-backend/package.json expected bun");
  expect(errors).toContain(".github/actions/setup-workspace/action.yml expected node");
  expect(errors).toContain(".github/workflows/ci.yml expected bun");
  expect(errors).toContain("apps/admin/Dockerfile expected nginx");
  expect(errors).toContain("e2e/system/docker-compose.e2e.gha-cache.yml expected node");
  expect(errors).toContain("docker/compose.prod.apps.yaml expected bun");
  expect(errors).toContain("docker/compose.dev.yaml expected node");
  expect(errors).toContain("Dockerfile.deps expected pnpm");
  expect(errors).toContain(".gitea/workflows/ci.yaml expected bun");
});

test("requires all offline toolchain pins even when a version or workflow disappears", () => {
  writeFileSync(join(root, "Dockerfile.deps"), "FROM node\n");
  rmSync(join(root, ".gitea/workflows/ci.yaml"));
  const errors = messages();
  for (const tool of ["node", "bun", "pnpm"]) expect(errors).toContain(`Dockerfile.deps expected ${tool}`);
  expect(errors).toContain(".gitea/workflows/ci.yaml required toolchain file was not found");
});
