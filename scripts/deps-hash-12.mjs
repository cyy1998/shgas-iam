#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";

const dependencyFields = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "overrides",
  "patchedDependencies",
  "trustedDependencies",
  "workspaces",
  "packageManager",
  "engines",
  "devEngines",
  "volta",
  "pnpm",
];

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const entries = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${entries.join(",")}}`;
}

function manifestContent(path) {
  const pkg = JSON.parse(readFileSync(path, "utf8"));
  const fields = dependencyFields.filter((key) => Object.hasOwn(pkg, key));
  return canonicalJson(Object.fromEntries(fields.map((key) => [key, pkg[key]])));
}

// Stage 1 runs before dependencies are installed. Accept only the workspace list syntax we can expand exactly.
function workspaceManifests(config) {
  const lines = config.split("\n");
  const start = lines.findIndex((line) => /^packages:\s*(?:#.*)?$/u.test(line));
  if (start < 0) throw new Error("Expected a packages list in pnpm-workspace.yaml");
  const manifests = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(?:#|$)/u.test(line)) continue;
    if (/^[\w-]+:/u.test(line)) break;
    const pattern = /^\s*-\s+(['"]?)([^\s'"#]+)\1\s*(?:#.*)?$/u.exec(line)?.[2];
    if (!pattern || !/^[\w@-][\w@.-]*(?:\/[\w@-][\w@.-]*)*(?:\/\*)?$/u.test(pattern)) {
      throw new Error(`Unsupported workspace glob in pnpm-workspace.yaml: ${line.trim()}`);
    }
    const matches = globSync(`${pattern}/package.json`);
    if (!matches.length && !pattern.endsWith("/*")) throw new Error(`Missing workspace package.json: ${pattern}`);
    manifests.push(...matches);
  }
  if (!manifests.length) throw new Error("No workspace manifests found in pnpm-workspace.yaml");
  return manifests.map(toPosix);
}

function toPosix(path) {
  return path.split(sep).join("/");
}

function patchFiles() {
  if (!existsSync("patches")) return [];
  return readdirSync("patches", { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => toPosix(join(entry.parentPath, entry.name)));
}

const read = (path) => readFileSync(path, "utf8").replace(/\r\n?/gu, "\n");
const manifests = new Set(["package.json", ...workspaceManifests(read("pnpm-workspace.yaml"))]);
const inputs = [
  ...manifests,
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  "Dockerfile.deps",
  ...["bun.lock", ".npmrc", "bunfig.toml", ".husky/install.mjs"].filter((path) => existsSync(path)),
  ...patchFiles(),
];

const hash = createHash("sha256");
for (const path of inputs.sort()) {
  hash.update(`${path}\n`);
  hash.update(manifests.has(path) ? manifestContent(path) : read(path));
}
console.log(hash.digest("hex").slice(0, 12));
