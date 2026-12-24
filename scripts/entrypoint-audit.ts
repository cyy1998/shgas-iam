import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import type { BuildMetafile } from "bun";
import { collectWorkspaceGraph, type WorkspaceGraph } from "./workspace-graph.ts";

const loginSecurity = ["bcrypt", "bcrypt-ts", "sm-crypto", "@cap.js/server", "pngjs"];
const backendSource = "apps/iam-backend/src";
const protocolPaths = [`${backendSource}/protocols/oidc`, `${backendSource}/protocols/custom-sso`];
export const oidcContinuationModules: ReadonlySet<string> = new Set([
  "auth",
  "continuation",
  "errors",
  "state",
  "wire",
]);

export const customSsoAuthModules: ReadonlySet<string> = new Set([
  "auth",
  "authorization.error",
  "protocol-validation.error",
  "internal/traffic-gate",
  "protocol/continuation",
  "protocol/state",
  "protocol/token-authentication",
]);

type AllowedPathRule = Readonly<{
  prefix: string;
  modules: ReadonlySet<string>;
}>;

type RoleAuditRule = Readonly<{
  entry: string;
  paths: readonly string[];
  allowedPaths?: readonly AllowedPathRule[];
  imports: readonly string[];
}>;

export const entrypointRoles: Readonly<Record<string, RoleAuditRule>> = {
  auth: {
    entry: `${backendSource}/entry/auth.ts`,
    paths: [
      `${backendSource}/directory/delegation`,
      `${backendSource}/documents/core/user/subject-facts`,
      `${backendSource}/documents/filter-engine`,
      "packages/contracts-core/src/document-filter",
      `${backendSource}/documents/jobs/worker.ts`,
    ],
    allowedPaths: [
      { prefix: `${backendSource}/protocols/oidc`, modules: oidcContinuationModules },
      { prefix: `${backendSource}/protocols/custom-sso`, modules: customSsoAuthModules },
    ],
    imports: ["oidc-provider", "jose", "@trpc/server"],
  },
  sso: {
    entry: `${backendSource}/entry/sso.ts`,
    paths: [
      `${backendSource}/identity/sms`,
      `${backendSource}/directory/delegation`,
      `${backendSource}/documents/jobs`,
      `${backendSource}/documents/core/user/producer`,
      `${backendSource}/documents/core/organization`,
    ],
    imports: [...loginSecurity, "pg-boss", "@trpc/server"],
  },
  integration: {
    entry: `${backendSource}/entry/integration.ts`,
    paths: [...protocolPaths, `${backendSource}/documents/jobs/worker.ts`],
    imports: [...loginSecurity, "@trpc/server"],
  },
  admin: {
    entry: `${backendSource}/entry/admin.ts`,
    paths: [...protocolPaths, `${backendSource}/identity/sms`, `${backendSource}/documents/jobs/worker.ts`],
    imports: ["sm-crypto", "@cap.js/server", "pngjs"],
  },
  worker: {
    entry: `${backendSource}/entry/worker.ts`,
    paths: [...protocolPaths, `${backendSource}/identity/sms`],
    imports: [...loginSecurity, "@trpc/server"],
  },
  ops: {
    entry: `${backendSource}/entry/ops.ts`,
    paths: [...protocolPaths, `${backendSource}/identity/sms`],
    imports: [
      "hono",
      "@hono/zod-openapi",
      "@scalar/hono-api-reference",
      "@trpc/server",
      "sm-crypto",
      "@cap.js/server",
      "pngjs",
    ],
  },
  gateway: {
    entry: "apps/gateway/src/main.ts",
    paths: [backendSource],
    imports: ["ioredis", "pg-boss", ...loginSecurity, "@trpc/server", "@hono/zod-openapi", "drizzle-orm"],
  },
};

export const bundleFile = (role: string) => `${role}/index.js`;

const atOrBelow = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
const npmPackage = (specifier: string) =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
const sourcePath = (file: string, repoRoot: string) =>
  (isAbsolute(file) ? relative(repoRoot, file) : file).split(sep).join("/");

function matchesPath(file: string, forbidden: string) {
  const modulePath = file.replace(/\.[cm]?[jt]sx?$/u, "");
  return forbidden.includes("/") ? atOrBelow(modulePath, forbidden) : modulePath.split("/").includes(forbidden);
}

function matchesImport(specifier: string, forbidden: string) {
  return forbidden.endsWith("/*") ? specifier.startsWith(forbidden.slice(0, -1)) : atOrBelow(specifier, forbidden);
}

function externalFlags(graph: WorkspaceGraph, workspaceName: string) {
  const names = new Set(Object.values(entrypointRoles).flatMap(({ imports }) => imports));
  for (const name of graph.byName.get(workspaceName)?.productionDependencies ?? []) {
    if (!graph.byName.has(name)) names.add(name);
  }
  return [...names].sort().map((name) => `--external=${name}`);
}

function readBundle(repoRoot: string, entry: string, bundlePath: string, flags: readonly string[]) {
  const directory = dirname(bundlePath);
  mkdirSync(directory);
  const metaPath = join(directory, "meta.json");
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "build",
      "--target=bun",
      ...flags,
      `--metafile=${metaPath}`,
      `--outfile=${bundlePath}`,
      entry,
    ],
    { cwd: repoRoot, stdout: "pipe", stderr: "pipe" },
  );
  if (!result.success) throw new Error(`Bun build failed: ${result.stderr.toString().trim() || result.exitCode}`);

  const meta: BuildMetafile = JSON.parse(readFileSync(metaPath, "utf8"));
  const artifact = readFileSync(bundlePath);
  const [output, extra] = Object.values(meta.outputs);
  const inputs = Object.keys(meta.inputs).map((file) => sourcePath(file, repoRoot));
  if (!output || extra || output.entryPoint !== entry || output.bytes !== artifact.length || !inputs.includes(entry)) {
    throw new Error("Bun metafile does not describe the expected entry and JavaScript output");
  }
  const imports = new Set<string>();
  for (const input of Object.values(meta.inputs)) {
    for (const item of input.imports) {
      if (item.external) imports.add(item.path);
    }
  }
  for (const item of output.imports) imports.add(item.path);
  for (const item of new Bun.Transpiler({ loader: "js" }).scanImports(artifact)) imports.add(item.path);

  return { artifact, inputs, imports: [...imports] };
}

function auditEntrypoints(repoRoot: string, graph: WorkspaceGraph, buildDir?: string, backendOnly = false) {
  const temp = mkdtempSync(join(tmpdir(), "iam-entrypoint-audit-"));
  try {
    const selected = Object.entries(entrypointRoles).filter(([role]) => !backendOnly || role !== "gateway");
    const reports = selected.map(([role, { entry, paths, allowedPaths = [], imports }]) => {
      const report = (message: string) => ({
        ruleId: "entrypoint-reachability",
        file: entry,
        line: 1,
        message: `${role} -> ${message}`,
      });
      try {
        const flags = externalFlags(graph, role === "gateway" ? "@iam/gateway-apisix" : "@iam/backend");
        const bundle = readBundle(repoRoot, entry, join(temp, bundleFile(role)), flags);
        const violations = [];
        for (const forbidden of paths) {
          const match = bundle.inputs.find((input) => matchesPath(input, forbidden));
          if (match) violations.push(report(`${forbidden} (bundled input ${match})`));
        }
        for (const { prefix, modules } of allowedPaths) {
          for (const input of bundle.inputs) {
            const modulePath = input.replace(/\.[cm]?[jt]sx?$/u, "");
            if (!atOrBelow(modulePath, prefix)) continue;
            const sub = modulePath === prefix ? "index" : modulePath.slice(prefix.length + 1);
            if (!modules.has(sub)) {
              violations.push(report(`${prefix}/${sub} (bundled input ${input} outside allowed modules)`));
            }
          }
        }
        for (const forbidden of imports) {
          const match = bundle.imports.find((specifier) => matchesImport(specifier, forbidden));
          if (match) violations.push(report(`${match} (external import)`));
        }
        for (const specifier of bundle.imports) {
          if (graph.byName.has(npmPackage(specifier))) {
            violations.push(report(`${specifier} (workspace import left outside the bundle)`));
          }
        }
        return {
          role,
          violations,
          bundle: {
            role,
            entry,
            file: bundleFile(role),
            bytes: bundle.artifact.length,
            tsInputs: bundle.inputs.filter((file) => /\.[cm]?tsx?$/u.test(file)).length,
            sha256: createHash("sha256").update(bundle.artifact).digest("hex"),
          },
        };
      } catch (error) {
        return { role, violations: [report(error instanceof Error ? error.message : String(error))] };
      }
    });
    const violations = reports.flatMap((report) => report.violations);
    if (buildDir !== undefined && violations.length === 0) {
      for (const { role } of reports) {
        mkdirSync(join(buildDir, role), { recursive: true });
        for (const file of [bundleFile(role), `${role}/meta.json`])
          copyFileSync(join(temp, file), join(buildDir, file));
      }
      writeFileSync(
        join(buildDir, "manifest.json"),
        `${JSON.stringify({ bun: Bun.version, bundles: reports.map(({ bundle }) => bundle) }, null, 2)}\n`,
      );
    }
    return { reports, violations };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function analyzeEntrypointReachability(repoRoot: string, graph = collectWorkspaceGraph(repoRoot)) {
  return auditEntrypoints(repoRoot, graph).violations;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { "build-dir": { type: "string" }, "backend-only": { type: "boolean" } } });
  const repoRoot = resolve(import.meta.dirname, "..");
  const { reports, violations } = auditEntrypoints(
    repoRoot,
    collectWorkspaceGraph(repoRoot),
    values["build-dir"],
    values["backend-only"],
  );
  for (const { role, bundle, violations: failures } of reports) {
    const stats = bundle ? ` | ${bundle.bytes} bytes | ${bundle.tsInputs} TS inputs` : "";
    console.log(`${role} ${failures.length ? "FAIL" : "PASS"}${stats}`);
  }
  for (const violation of violations) console.error(`[entrypoint-reachability] ${violation.message}`);
  if (violations.length > 0) process.exitCode = 1;
}
