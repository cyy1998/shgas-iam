#!/usr/bin/env node
import "./require-linux.ts";
import { execFileSync } from "node:child_process";
import process from "node:process";
import { parseArgs } from "node:util";
import { runPnpmCommand } from "./pnpm-command.ts";

function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const ROOT_DOCUMENTATION_FILES = new Set(["README.md", "AGENTS.md", "GLOSSARY.md"]);
const WORKSPACE_README_PATTERN = /^(?:apps|packages)\/[^/]+\/README\.md$/;

function isDocumentation(path: string) {
  return (
    (path.startsWith("docs/") && path.endsWith(".md")) ||
    ROOT_DOCUMENTATION_FILES.has(path) ||
    WORKSPACE_README_PATTERN.test(path)
  );
}

function inspectDiff(
  baseRef: string,
): { ok: true; base: string; candidate: string; filesToFormat: string[] } | { ok: false; reason: string } {
  const base = git("rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`).trim();
  const candidate = git("rev-parse", "--verify", "HEAD^{commit}").trim();
  if (git("merge-base", base, candidate).trim() !== base) {
    return {
      ok: false,
      reason: "The target commit must be an ancestor of HEAD. Integrate the target branch before verifying.",
    };
  }

  // Compare both paths of a rename and reject mode changes or symlinks.
  const changes = git("diff", "--raw", "-z", "--no-color", "--no-renames", base, candidate, "--");
  if (!changes) {
    return { ok: false, reason: "The candidate has no changes relative to the target commit." };
  }

  const fields = changes.split("\0");
  const filesToFormat = [];
  for (let index = 0; index < fields.length - 1; index += 2) {
    const metadata = fields[index];
    const path = fields[index + 1];
    if (!metadata || !path) throw new Error("Unexpected git diff record.");
    const [previousMode, mode] = metadata.slice(1).split(" ", 2);
    if (!isDocumentation(path) || ![previousMode, mode].every((value) => value === "000000" || value === "100644")) {
      return {
        ok: false,
        reason: `Change outside the documentation-only scope: ${JSON.stringify(path)}. Run pnpm check.`,
      };
    }
    if (mode === "100644") filesToFormat.push(path);
  }

  return { ok: true, base, candidate, filesToFormat };
}

function classifyDocsOnly(baseRef: string) {
  try {
    const inspection = inspectDiff(baseRef);
    console.log(inspection.ok ? "true" : "false");
    return 0;
  } catch {
    console.log("false");
    return 0;
  }
}

function verifyDocs(baseRef: string) {
  const pnpmCli = process.env.npm_execpath || "pnpm";
  if (git("status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none")) {
    throw new Error("Commit the candidate and use a clean worktree.");
  }

  const inspection = inspectDiff(baseRef);
  if (!inspection.ok) {
    throw new Error(inspection.reason);
  }
  const { base, candidate, filesToFormat } = inspection;

  console.log(`[verify-docs] ${base}..${candidate}`);
  execFileSync("git", ["diff", "--check", base, candidate, "--"], { stdio: "inherit" });
  const checks = [["check:docs"]];
  if (filesToFormat.length > 0) checks.unshift(["exec", "prettier", "--check", "--", ...filesToFormat]);
  for (const command of checks) {
    const result = runPnpmCommand(pnpmCli, command);
    if (result.error) throw result.error;
    if (result.signal) {
      process.kill(process.pid, result.signal);
      return 1;
    }
    if (result.status !== 0) return result.status ?? 1;
  }
  console.log("[verify-docs] passed");
  return 0;
}

try {
  const args = process.argv.slice(2);
  const { values, tokens } = parseArgs({
    args: args[0] === "--" ? args.slice(1) : args,
    options: { classify: { type: "boolean" }, base: { type: "string" } },
    tokens: true,
  });
  const [first] = tokens;
  if (
    !values.base ||
    tokens.length !== (values.classify ? 2 : 1) ||
    (values.classify && (first?.kind !== "option" || first.name !== "classify"))
  ) {
    throw new Error("Usage: node scripts/verify-docs.ts [--classify] --base <target-commit>");
  }
  process.exitCode = values.classify ? classifyDocsOnly(values.base) : verifyDocs(values.base);
} catch (error) {
  console.error(`[verify-docs] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
