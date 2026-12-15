import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const script = join(import.meta.dirname, "../deps-hash-12.mjs");
const files = {
  "package.json": '{"packageManager":"pnpm@12.26.0","scripts":{"build":"original"}}',
  "pnpm-workspace.yaml": "packages: # workspaces\n  - 'apps/*' # one level\n  - \"e2e/system\"\ntrustLockfile: true\n",
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "apps/a/package.json": '{"name":"a","dependencies":{"z":"2","a":"1"}}',
  "e2e/system/package.json": '{"devDependencies":{"example":"1"}}',
  "patches/nested/fix.patch": "before\nafter\n",
  "Dockerfile.deps": "FROM node:24-alpine\n",
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "iam-deps-hash-"));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run() {
  return Bun.spawnSync(["node", script], { cwd: root });
}

function hash() {
  const { stdout, stderr, exitCode } = run();
  expect(exitCode, stderr.toString()).toBe(0);
  const tag = stdout.toString().trim();
  expect(tag).toMatch(/^[a-f0-9]{12}$/u);
  return tag;
}

test("LF and CRLF checkouts produce the same image tag", () => {
  const before = hash();
  for (const [file, content] of Object.entries(files)) {
    writeFileSync(join(root, file), content.replaceAll("\n", "\r\n"));
  }
  expect(hash()).toBe(before);
});

test("script edits, manifest formatting and dependency key order do not change the tag", () => {
  const before = hash();
  writeFileSync(join(root, "package.json"), '{"scripts":{"build":"new"},"packageManager":"pnpm@12.26.0"}');
  writeFileSync(join(root, "apps/a/package.json"), '{ "dependencies": { "a": "1", "z": "2" }, "description": "new" }');
  expect(hash()).toBe(before);
});

test.each([
  ["package.json", "pnpm@12.26.0", "pnpm@12.26.1"],
  ["apps/a/package.json", '"z":"2"', '"z":"3"'],
  ["e2e/system/package.json", '"example":"1"', '"example":"2"'],
  ["pnpm-lock.yaml", "9.0", "9.1"],
  ["patches/nested/fix.patch", "after", "updated"],
  ["Dockerfile.deps", "24-alpine", "25-alpine"],
])("changes the tag when %s changes", (file, from, to) => {
  const before = hash();
  const path = join(root, file);
  writeFileSync(path, readFileSync(path, "utf8").replace(from, to));
  expect(hash()).not.toBe(before);
});

test.each(["apps/**", "apps/*/nested", "!apps/a", "packages/{a,b}", "../outside"])(
  "rejects unsupported workspace glob %s even after a valid entry",
  (pattern) => {
    writeFileSync(join(root, "pnpm-workspace.yaml"), `packages:\n  - apps/*\n  - '${pattern}'\n`);
    const { exitCode, stdout, stderr } = run();
    expect(exitCode).not.toBe(0);
    expect(stdout.toString()).toBe("");
    expect(stderr.toString()).toContain(pattern);
  },
);
