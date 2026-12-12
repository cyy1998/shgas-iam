import { createHash } from "node:crypto";
import { existsSync, globSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import process from "node:process";
import ts from "typescript";
import { analyzeEntrypointReachability, customSsoAuthModules, oidcContinuationModules } from "./entrypoint-audit.ts";
import { discoverIntegrationWorkspaces, validateIntegrationManifest } from "./test-resources/integration-selection.ts";
import {
  collectWorkspaceGraph,
  expandWorkspaceClosure,
  type WorkspaceGraph,
  type WorkspaceNode,
} from "./workspace-graph.ts";

export type ArchitectureViolation = Readonly<{
  ruleId: string;
  file: string;
  line: number;
  message: string;
}>;

type DependencyDecl =
  | ts.ImportDeclaration
  | ts.ExportDeclaration
  | ts.ImportEqualsDeclaration
  | ts.ImportTypeNode
  | ts.CallExpression;
type IndexedFile = Readonly<{
  file: string;
  sourceFile: ts.SourceFile;
  dependencies: readonly { declaration: DependencyDecl; moduleSpecifier: string }[];
}>;
type PathAlias = Readonly<{ prefix: string; target: string; exact: boolean }>;
type SelfPackageExport = Readonly<{ prefix: string; suffix: string; targets: readonly string[]; exact: boolean }>;
type ModuleResolver = (file: string, specifier: string) => string | undefined;
type BackendModuleResolver = (file: string, specifier: string) => readonly string[];
const excludedDirs = new Set([
  "__generated__",
  "__mocks__",
  "__tests__",
  ".turbo",
  "build",
  "coverage",
  "dist",
  "generated",
  "node_modules",
  "out",
  "test",
  "test-integration",
  "testing",
  "tests",
]);
const testFilePattern = /\.(?:spec|test)\.[cm]?[jt]sx?$/u;
const e2eSourceUnitTests = new Set(["managed-iam-input.test.ts", "e2e-stubs-server.test.ts"]);
const runnerAgnosticTestSupportEntries = ["./external-test-resources", "./assertions"];
const contractWorkspaces = new Set(["@iam/contracts-core", "@iam/contracts-auth", "@iam/contracts-directory"]);
const contractServerDependencies = new Set(["hono", "drizzle-orm", "postgres", "ioredis"]);

const browserContracts = new Map<string, ReadonlySet<string>>([
  ["@iam/admin", new Set(["@iam/contracts-core", "@iam/contracts-directory"])],
  ["@iam/sso", new Set(["@iam/contracts-core", "@iam/contracts-auth"])],
]);

const frontendDependencies = new Map<string, readonly string[]>([
  ["entry", ["app", "assets", "constants", "utils"]],
  ["app", ["app", "assets", "pages", "features", "components", "hooks", "services", "utils", "constants", "types"]],
  ["pages", ["app", "assets", "pages", "features", "components", "hooks", "services", "utils", "constants", "types"]],
  ["features", ["app", "assets", "features", "components", "hooks", "services", "utils", "constants", "types"]],
  ["components", ["assets", "components", "utils", "constants", "types"]],
  ["hooks", ["hooks", "utils", "constants", "types"]],
  ["services", ["services", "lib", "utils", "constants", "types"]],
  ["lib", ["lib", "utils", "constants", "types"]],
  ["utils", ["utils", "constants", "types"]],
  ["constants", ["constants", "types"]],
  ["types", ["types"]],
]);
const frontendAppInterfaces = new Map<string, ReadonlySet<string>>([
  ["@iam/admin", new Set(["app/access.ts", "app/session.ts", "app/route-registry.ts", "app/theme.ts"])],
  ["@iam/sso", new Set(["app/feedback.ts"])],
]);
const frontendNonUiLayers = new Set(["services", "lib", "utils", "hooks", "constants", "types"]);

const backendSource = "apps/iam-backend/src";
const authSource = `${backendSource}/surfaces/auth`;
const authEntry = `${backendSource}/entry/auth.ts`;
const oidcSource = `${backendSource}/protocols/oidc`;
const oidcWechatQrModule = `${oidcSource}/wechat-qr`;
const customSsoSource = `${backendSource}/protocols/custom-sso`;
const roleAssignmentSchema = `${backendSource}/platform/db/schema`;
const roleAssignmentSchemaOwners = [
  `${backendSource}/directory/assignment-resolution/role-assignment`,
  `${backendSource}/directory/role`,
  `${backendSource}/directory/initialization`,
];

const backendDependencies = new Map<string, readonly string[]>([
  ["entry", []],
  ["surfaces", ["directory", "documents", "identity", "platform", "protocols"]],
  ["documents", ["directory", "platform"]],
  ["protocols", ["directory", "identity", "platform"]],
  ["identity", ["directory", "platform"]],
  ["directory", ["platform"]],
  ["platform", []],
]);
const protocolDirectoryNamedInterfaces = new Set([`${backendSource}/directory/domain/client/index.ts`]);
const backendHttpPackages = new Set(["hono", "@hono/zod-openapi", "@trpc/server"]);
const surfaceStoragePackages = new Set(["drizzle-orm", "postgres"]);
const forbiddenSurfaceDirectories = new Set(["composition", "services", "use-cases", "repositories", "domain"]);
const sourceExtensions = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
const sourceExtensionSubstitutions: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx", ".d.ts"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};
const backendRoles = ["admin", "auth", "integration", "sso", "worker", "ops"];
const namedInterfacesByOwner = {
  directory: [
    "admin/audit.ts",
    "admin/pagination.ts",
    "admin/source-command.ts",
    "assignment-resolution/organization-responsibility/index.ts",
    "assignment-resolution/role-assignment/index.ts",
    "authorization/admin.ts",
    "client/admin.ts",
    "custom-attribute/admin.ts",
    "delegation/index.ts",
    "delegation/resolve.ts",
    "domain/audit/index.ts",
    "domain/client/index.ts",
    "domain/custom-attributes/custom-attribute.rules.ts",
    "domain/employment/employment-date.ts",
    "domain/organization/index.ts",
    "domain/user/index.ts",
    "employment/admin.ts",
    "employment/sweep.ts",
    "employment/verify.ts",
    "initialization/source.ts",
    "organization-responsibility/admin.ts",
    "organization/admin.ts",
    "organization/internal-commands.ts",
    "organization/internal-queries.ts",
    "position/admin.ts",
    "role/admin.ts",
    "source-changes.ts",
    "system-config/admin.ts",
    "system-config/runtime.ts",
    "user/admin.ts",
    "user/auth-facts.ts",
    "user/facts.ts",
    "user/purveyor-facts.ts",
    "user/purveyor-registration.ts",
  ],
  identity: [
    "authentication/human-verification.ts",
    "authentication/login.ts",
    "authentication/sms-challenge.ts",
    "authentication/wechat-qr.ts",
    "client-snapshot/index.ts",
    "credentials/index.ts",
    "login-restriction/login-restriction.ts",
    "login-restriction/redis-login-restriction-store.ts",
    "refresh-token-family/index.ts",
    "session-kernel/index.ts",
    "session-management/admin.ts",
    "session-management/offline.ts",
    "sms/index.ts",
    "subject-access/index.ts",
  ],
  documents: [
    "core/organization/index.ts",
    "core/organization/maintenance.ts",
    "core/user/admission.ts",
    "core/user/index.ts",
    "core/user/login-query.ts",
    "core/user/maintenance/index.ts",
    "core/user/query/index.ts",
    "core/user/subject-facts/index.ts",
    "filter-engine/index.ts",
    "jobs/documents/command/index.ts",
    "jobs/documents/organization/worker-module.ts",
    "jobs/documents/organization/write-resources.ts",
    "jobs/documents/user/worker-module.ts",
    "jobs/documents/user/write-resources.ts",
    "jobs/options.ts",
  ],
  protocols: ["custom-sso/auth.ts", "custom-sso/sso.ts", "oidc/sso.ts", "oidc/wechat-qr.ts"],
  platform: [
    "db/audit/index.ts",
    "db/index.ts",
    "db/maintenance.ts",
    "db/postgres-error.ts",
    "db/query-utils.ts",
    "db/schema/public.ts",
    "db/schema/role-assignments.ts",
    "db/sql.ts",
    "http/audit-request-context.ts",
    "http/core/create-app.ts",
    "http/core/create-router.ts",
    "http/core/define-config.ts",
    "http/core/openapi/helpers/common-error-responses.ts",
    "http/core/openapi/helpers/json-content-required.ts",
    "http/core/openapi/helpers/json-content.ts",
    "http/core/openapi/schemas/create-success-schema.ts",
    "http/core/openapi/schemas/error-response-schema.ts",
    "http/core/request-context.ts",
    "http/http/custom-sso-delivery.openapi.ts",
    "http/http/index.ts",
    "http/http/subject-access.ts",
    "http/middlewares/public-authentication.ts",
    "http/server-lifecycle.ts",
    "http/types/lib.ts",
    "runtime/env-schema.ts",
    "runtime/errors/index.ts",
    "runtime/logger/index.ts",
    "runtime/maintenance/index.ts",
    "runtime/observability/index.ts",
    "runtime/password-hasher.ts",
    "runtime/process/owned-process-tree.ts",
    "runtime/pkce.ts",
    "runtime/reauth.ts",
    "runtime/redis/atomic-state-scripts.ts",
    "runtime/redis/client-auth-rate-limit.ts",
    "runtime/redis/config.ts",
    "runtime/redis/connection.ts",
    "runtime/redis/fixed-window-counter.ts",
    "runtime/runtime-primitives.ts",
    "unit-of-work/index.ts",
  ],
  surfaces: backendRoles.map((role) => `${role}/bootstrap.ts`),
};
const namedInterfaceFiles = new Set(
  Object.entries(namedInterfacesByOwner).flatMap(([owner, files]) =>
    files.map((file) => `${backendSource}/${owner}/${file}`),
  ),
);
const wildcardExportExceptions = new Set([
  `${roleAssignmentSchema}/public.ts`,
  `${roleAssignmentSchema}/role-assignments.ts`,
]);

export function analyzeRepositoryArchitecture(repoRoot: string): readonly ArchitectureViolation[] {
  const graph = collectWorkspaceGraph(repoRoot);
  if (graph.invalidManifests.size > 0) {
    throw new Error(`Invalid workspace manifests: ${[...graph.invalidManifests].join(", ")}`);
  }
  const workspaces = [...graph.byManifestPath.values()];
  const violations: ArchitectureViolation[] = [];
  const report = (ruleId: string, file: string, line: number, message: string) =>
    violations.push({ ruleId, file, line, message });

  let resolveBackendModule: ModuleResolver = (file, specifier) => {
    if (specifier.startsWith("@backend/")) return posix.join(backendSource, specifier.slice("@backend/".length));
    if (isRelative(specifier)) return posix.join(posix.dirname(file), specifier);
  };

  for (const workspace of workspaces.filter(hasProtectedSources)) {
    const sourceRoot = `${workspace.directory}/src`;
    const aliases = readWorkspacePathAliases(repoRoot, workspace);
    const sources = loadWorkspaceSources(repoRoot, sourceRoot, workspace.iamWorkspace?.kind === "frontend");
    checkUnusedWorkspaceDependencies(sources, workspace, report);
    if (workspace.iamWorkspace?.kind === "frontend") {
      checkBrowserDependencies(sources, workspace, aliases, report);
      checkModularFrontend(sources, sourceRoot, workspace, aliases, report);
      continue;
    }
    checkWorkspaceSourceDependencies(sources, sourceRoot, workspace, aliases, report);
    if (sourceRoot === backendSource) {
      const resolveModules = createBackendModuleResolver(workspace, aliases);
      resolveBackendModule = (file, specifier) => resolveModules(file, specifier)[0];
      checkModularBackend(sources, resolveModules, report);
      checkBackendModuleBoundaries(sources, resolveModules, report);
    }
  }
  checkProductionDependencies(graph, workspaces, report);
  checkCapAssets(repoRoot, report);
  checkDockerBuildClosure(repoRoot, graph, report);
  checkRunnerAgnosticTestSupport(repoRoot, graph.byName.get("@iam/test-support"), report);
  checkBunAsyncAssertions(repoRoot, workspaces, report);
  checkE2ESourceUnitTests(repoRoot, report);
  checkAdminAntdMocks(repoRoot, report);
  checkIntegrationCoreTableSeeder(repoRoot, resolveBackendModule, report);
  for (const workspace of discoverIntegrationWorkspaces(repoRoot, graph)) {
    try {
      validateIntegrationManifest(workspace);
    } catch (error) {
      report(
        "integration-manifest-consistency",
        workspace.manifestPath,
        1,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  violations.push(...analyzeEntrypointReachability(repoRoot, graph));
  return violations.sort(compareViolations);
}

const isApp = ({ directory }: WorkspaceNode) => directory.startsWith("apps/");
const hasProtectedSources = (workspace: WorkspaceNode) =>
  workspace.iamWorkspace?.kind !== "e2e" &&
  (isApp(workspace) ||
    (workspace.directory.startsWith("packages/") && workspace.iamWorkspace?.kind !== "test-support"));
const isTestHelper = (file: string) => /(?:testing|-fixture)\.ts$/u.test(file);

function readWorkspacePathAliases(repoRoot: string, workspace: WorkspaceNode): PathAlias[] {
  const configPath = join(repoRoot, workspace.directory, "tsconfig.json");
  if (!existsSync(configPath)) return [];
  const paths = ts.parseConfigFileTextToJson(configPath, readFileSync(configPath, "utf8")).config?.compilerOptions
    ?.paths as Record<string, unknown> | undefined;
  if (!paths || typeof paths !== "object") return [];
  return Object.entries(paths).flatMap(([pattern, targets]) => {
    const target = Array.isArray(targets) && typeof targets[0] === "string" ? targets[0] : undefined;
    if (!target) return [];
    const exact = !pattern.endsWith("*");
    return [{ prefix: exact ? pattern : pattern.slice(0, -1), target: target.replace(/\*$/u, ""), exact }];
  });
}

function resolveAliasTarget(workspace: WorkspaceNode, specifier: string, aliases: readonly PathAlias[]) {
  for (const { prefix, target, exact } of aliases) {
    if (exact ? specifier === prefix : specifier.startsWith(prefix)) {
      return posix.join(workspace.directory, `${target}${exact ? "" : specifier.slice(prefix.length)}`);
    }
  }
}

function exportTargets(entry: unknown): string[] {
  if (typeof entry === "string") return [entry];
  if (!entry || typeof entry !== "object") return [];
  return Object.values(entry).flatMap(exportTargets);
}

function readWorkspaceSelfExports(workspace: WorkspaceNode): SelfPackageExport[] {
  const packageName = workspace.name;
  if (!packageName) return [];
  const manifest = JSON.parse(workspace.manifestText) as { exports?: unknown };
  const exportsField = manifest.exports;
  const entries = exportsField && typeof exportsField === "object" ? Object.entries(exportsField) : [];
  if (!entries.some(([key]) => key.startsWith("."))) {
    return [{ prefix: packageName, suffix: "", targets: exportTargets(exportsField), exact: true }];
  }
  return entries
    .map<SelfPackageExport>(([subpath, value]) => {
      const targets = exportTargets(value);
      const fullSpec = subpath === "." ? packageName : `${packageName}${subpath.replace(/^\.\//u, "/")}`;
      const starIndex = fullSpec.indexOf("*");
      if (starIndex === -1) return { prefix: fullSpec, suffix: "", targets, exact: true };
      return { prefix: fullSpec.slice(0, starIndex), suffix: fullSpec.slice(starIndex + 1), targets, exact: false };
    })
    .sort(
      (a, b) =>
        Number(b.exact) - Number(a.exact) || b.prefix.length - a.prefix.length || b.suffix.length - a.suffix.length,
    );
}

function resolveSelfExportTargets(
  workspace: WorkspaceNode,
  specifier: string,
  selfExports: readonly SelfPackageExport[],
) {
  for (const { prefix, suffix, targets, exact } of selfExports) {
    if (exact) {
      if (specifier === prefix) return targets.map((target) => posix.join(workspace.directory, target));
      continue;
    }
    if (
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix) &&
      specifier.length >= prefix.length + suffix.length
    ) {
      const matched = specifier.slice(prefix.length, suffix.length > 0 ? -suffix.length : undefined);
      return targets.map((target) => posix.join(workspace.directory, target.replaceAll("*", matched)));
    }
  }
  return [];
}

function createBackendModuleResolver(workspace: WorkspaceNode, aliases: readonly PathAlias[]): BackendModuleResolver {
  const selfExports = readWorkspaceSelfExports(workspace);
  return (file, specifier) => {
    const alias = resolveAliasTarget(workspace, specifier, aliases);
    if (alias) return [alias];
    if (isRelative(specifier)) return [posix.join(posix.dirname(file), specifier)];
    return [...new Set(resolveSelfExportTargets(workspace, specifier, selfExports))];
  };
}

function loadWorkspaceSources(repoRoot: string, sourceRoot: string, includeJs = false): IndexedFile[] {
  const root = join(repoRoot, sourceRoot);
  if (!existsSync(root)) return [];
  const files: string[] = [];
  const sourceFilePattern = includeJs || sourceRoot === backendSource ? /\.[cm]?[jt]sx?$/u : /\.(?:ts|tsx|mts)$/u;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareText(a.name, b.name))) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!excludedDirs.has(entry.name)) walk(fullPath);
      } else if (entry.isFile() && sourceFilePattern.test(entry.name) && !testFilePattern.test(entry.name)) {
        files.push(fullPath);
      }
    }
  };
  walk(root);

  return files.map((absoluteFile) => {
    const file = relative(repoRoot, absoluteFile).split(sep).join("/");
    const sourceFile = ts.createSourceFile(file, readFileSync(absoluteFile, "utf8"), ts.ScriptTarget.Latest, true);
    const dependencies: { declaration: DependencyDecl; moduleSpecifier: string }[] = [];
    const visit = (node: ts.Node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        dependencies.push({ declaration: node, moduleSpecifier: node.moduleSpecifier.text });
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteralLike(node.moduleReference.expression)
      ) {
        dependencies.push({ declaration: node, moduleSpecifier: node.moduleReference.expression.text });
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteralLike(node.argument.literal)
      ) {
        dependencies.push({ declaration: node, moduleSpecifier: node.argument.literal.text });
      } else if (isModuleLoad(node)) {
        const specifier = node.arguments[0] && unwrapExpression(node.arguments[0]);
        if (specifier && ts.isStringLiteralLike(specifier)) {
          dependencies.push({ declaration: node, moduleSpecifier: specifier.text });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return { file, sourceFile, dependencies };
  });
}

function isModuleLoad(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false;
  const callee = unwrapExpression(node.expression);
  return callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require");
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isTypeAssertionExpression(expression) ||
    ts.isSatisfiesExpression(expression) ||
    ts.isNonNullExpression(expression)
  ) {
    expression = expression.expression;
  }
  return expression;
}

type Report = (ruleId: string, file: string, line: number, message: string) => void;

function checkRunnerAgnosticTestSupport(repoRoot: string, workspace: WorkspaceNode | undefined, report: Report) {
  if (!workspace) return;
  const ruleId = "test-support-runner-boundary";
  const { exports }: { exports?: Record<string, unknown> } = JSON.parse(workspace.manifestText);
  const packageRoot = join(repoRoot, workspace.directory);
  const visited = new Set<string>();
  const selfImportPrefix = "@iam/test-support/";
  const exportTarget = (subpath: string) => {
    const target = exports?.[subpath];
    if (typeof target === "string") return resolve(packageRoot, target);
  };

  function visit(file: string) {
    if (visited.has(file)) return;
    visited.add(file);
    const source = readFileSync(file, "utf8");
    for (const { fileName: specifier, pos } of ts.preProcessFile(source, true, true).importedFiles) {
      if (specifier === "bun" || specifier.startsWith("bun:")) {
        const line = source.slice(0, pos).split(/\r\n?|\n/u).length;
        report(
          ruleId,
          relative(repoRoot, file).split(sep).join("/"),
          line,
          `Runner-agnostic test support must not import or re-export "${specifier}".`,
        );
        continue;
      }
      if (specifier.startsWith(selfImportPrefix)) {
        const target = exportTarget(`./${specifier.slice(selfImportPrefix.length)}`);
        if (target && ts.sys.fileExists(target)) visit(target);
      } else if (isRelative(specifier)) {
        const direct = resolve(dirname(file), specifier);
        const target = ts.sys.fileExists(direct)
          ? direct
          : ts.resolveModuleName(specifier, file, { moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys)
              .resolvedModule?.resolvedFileName;
        if (target) visit(target);
      }
    }
  }

  for (const subpath of runnerAgnosticTestSupportEntries) {
    const target = exportTarget(subpath);
    if (target && ts.sys.fileExists(target)) visit(target);
    else
      report(
        ruleId,
        workspace.manifestPath,
        dependencyLine(workspace.manifestText, subpath),
        `Expected a source file export for "${subpath}".`,
      );
  }
}

function checkCapAssets(repoRoot: string, report: Report) {
  const directory = "apps/sso/public/cap";
  const expected = new Map([
    ["cap_wasm_bg.wasm", "e4f3c00246a775193661f9277ca1288cd310a6514de166ecc2176ccd26fb06a9"],
    ["pako_inflate.min.js", "fa226c8e1e3556993260e6a5c1fe94e225da59b3418a06811fdc51d308f8bb43"],
  ]);
  const root = join(repoRoot, directory);
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    return report("cap-assets", directory, 1, "Missing vendored CAP directory.");
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    const digest = expected.get(entry.name);
    if (
      !digest ||
      !entry.isFile() ||
      createHash("sha256")
        .update(readFileSync(join(repoRoot, file)))
        .digest("hex") !== digest
    ) {
      report("cap-assets", file, 1, "Unexpected CAP asset. Review the vendor update and its SHA-256 together.");
    }
    expected.delete(entry.name);
  }
  for (const name of expected.keys()) report("cap-assets", join(directory, name), 1, "Missing vendored CAP asset.");
}

function checkBunAsyncAssertions(repoRoot: string, workspaces: readonly WorkspaceNode[], report: Report) {
  const patterns = ["e2e/system/src/**/*.{ts,tsx}"];
  for (const { directory, iamWorkspace } of workspaces) {
    if (iamWorkspace?.kind === "frontend" || directory === "apps/admin" || directory === "apps/sso") continue;
    patterns.push(
      `${directory}/test-integration/**/*.{ts,tsx}`,
      `${directory}/src/**/__tests__/**/*.{ts,tsx}`,
      `${directory}/src/**/*.test.{ts,tsx}`,
    );
  }
  for (const file of globSync(patterns, { cwd: repoRoot, exclude: ["**/node_modules"] })) {
    const sourceFile = ts.createSourceFile(file, readFileSync(join(repoRoot, file), "utf8"), ts.ScriptTarget.Latest);
    const expectNames = new Set(["expect"]);
    for (const statement of sourceFile.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== "bun:test"
      )
        continue;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      for (const specifier of bindings.elements) {
        if ((specifier.propertyName ?? specifier.name).text === "expect") expectNames.add(specifier.name.text);
      }
    }
    const visit = (node: ts.Node) => {
      const matcher = bannedBunAsyncMatcher(node, expectNames);
      if (matcher) {
        report(
          "bun-async-assertion",
          file,
          lineOf(sourceFile, node),
          `Bun tests must await the result or catch the rejection before asserting instead of using ${matcher}.`,
        );
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
}

function checkE2ESourceUnitTests(repoRoot: string, report: Report) {
  const root = join(repoRoot, "e2e/system/src/__tests__");
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory() || (entry.parentPath === root && e2eSourceUnitTests.has(entry.name))) continue;
    report(
      "e2e-source-unit-test-allowlist",
      relative(repoRoot, join(entry.parentPath, entry.name)),
      1,
      "E2E source unit tests are limited to managed-iam-input.test.ts and e2e-stubs-server.test.ts.",
    );
  }
}

function checkAdminAntdMocks(repoRoot: string, report: Report) {
  const files = globSync(
    [
      "apps/admin/**/*.{spec,test}.{ts,tsx,mts}",
      "apps/admin/**/__tests__/**/*.{ts,tsx,mts}",
      "apps/admin/test/**/*.{ts,tsx,mts}",
    ],
    { cwd: repoRoot, exclude: ["**/node_modules", "**/dist", "**/.turbo"] },
  );
  for (const file of files) {
    const sourceFile = ts.createSourceFile(file, readFileSync(join(repoRoot, file), "utf8"), ts.ScriptTarget.Latest);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const { expression, name } = node.expression;
        const [target] = node.arguments;
        if (
          ts.isIdentifier(expression) &&
          expression.text === "vi" &&
          (name.text === "mock" || name.text === "doMock") &&
          target &&
          ts.isStringLiteralLike(target) &&
          target.text === "antd"
        ) {
          report(
            "admin-antd-mock",
            file,
            lineOf(sourceFile, node),
            'Admin tests must use real Ant Design components instead of vi.mock("antd").',
          );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
}

const seededCoreTables = new Set(["users", "organizations", "positions", "employments", "roles", "clients"]);
const rejectionWrappers = new Set(["captureRejection", "expectRejection"]);

function collectCoreTableImports(sourceFile: ts.SourceFile, resolveModule: ModuleResolver) {
  const directAliases = new Map<string, string>();
  const namespaceAliases = new Set<string>();
  const rejectionAliases = new Set<string>();
  for (const stmt of sourceFile.statements) {
    if (
      ts.isImportEqualsDeclaration(stmt) &&
      ts.isExternalModuleReference(stmt.moduleReference) &&
      ts.isStringLiteralLike(stmt.moduleReference.expression)
    ) {
      const target = resolveModule(sourceFile.fileName, stmt.moduleReference.expression.text);
      if (target && isAtOrBelow(normalizeModuleTarget(target), `${backendSource}/platform/db/schema`)) {
        namespaceAliases.add(stmt.name.text);
      }
      continue;
    }
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || !stmt.importClause) continue;
    const spec = stmt.moduleSpecifier.text;
    const bindings = stmt.importClause.namedBindings;
    if (!bindings) continue;
    const target = resolveModule(sourceFile.fileName, spec);
    if (target && isAtOrBelow(normalizeModuleTarget(target), `${backendSource}/platform/db/schema`)) {
      if (ts.isNamespaceImport(bindings)) {
        namespaceAliases.add(bindings.name.text);
      } else if (ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const orig = (el.propertyName ?? el.name).text;
          if (seededCoreTables.has(orig)) directAliases.set(el.name.text, orig);
        }
      }
    } else if (spec === "@iam/test-support/assertions" && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const orig = (el.propertyName ?? el.name).text;
        if (rejectionWrappers.has(orig)) rejectionAliases.add(el.name.text);
      }
    }
  }
  return { directAliases, namespaceAliases, rejectionAliases };
}

function isDirectlyInsideRejectionWrapper(node: ts.Node, rejectionAliases: ReadonlySet<string>) {
  let current: ts.Node = node;
  while (current.parent) {
    const parent = current.parent;
    if (ts.isCallExpression(parent) && parent.arguments.includes(current as ts.Expression)) {
      return ts.isIdentifier(parent.expression) && rejectionAliases.has(parent.expression.text);
    }
    if (
      ts.isPropertyAccessExpression(parent) ||
      (ts.isCallExpression(parent) && parent.expression === current) ||
      ts.isParenthesizedExpression(parent) ||
      ts.isAwaitExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isNonNullExpression(parent)
    ) {
      current = parent;
      continue;
    }
    return false;
  }
  return false;
}

function resolveCoreTableArg(
  arg: ts.Expression,
  directAliases: ReadonlyMap<string, string>,
  namespaceAliases: ReadonlySet<string>,
) {
  if (ts.isIdentifier(arg)) return directAliases.get(arg.text);
  if (
    ts.isPropertyAccessExpression(arg) &&
    ts.isIdentifier(arg.expression) &&
    namespaceAliases.has(arg.expression.text) &&
    seededCoreTables.has(arg.name.text)
  ) {
    return arg.name.text;
  }
  return undefined;
}

function checkIntegrationCoreTableSeeder(repoRoot: string, resolveModule: ModuleResolver, report: Report) {
  const files = globSync(
    [
      "apps/iam-backend/test-integration/admin/**/*.integration.test.ts",
      "apps/iam-backend/test-integration/integration/**/*.integration.test.ts",
    ],
    { cwd: repoRoot, exclude: ["**/node_modules", "**/dist"] },
  );
  for (const file of files) {
    const sourceFile = ts.createSourceFile(
      file,
      readFileSync(join(repoRoot, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const { directAliases, namespaceAliases, rejectionAliases } = collectCoreTableImports(sourceFile, resolveModule);
    if (directAliases.size === 0 && namespaceAliases.size === 0) continue;
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "insert"
      ) {
        const [tableArg] = node.arguments;
        const tableName = tableArg ? resolveCoreTableArg(tableArg, directAliases, namespaceAliases) : undefined;
        if (tableName && !isDirectlyInsideRejectionWrapper(node, rejectionAliases)) {
          report(
            "integration-core-table-seeder",
            file,
            lineOf(sourceFile, node),
            `Use @backend/platform/db/testing/seed helpers instead of raw .insert(${tableName}) outside captureRejection/expectRejection constraint checks.`,
          );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
}

function bannedBunAsyncMatcher(node: ts.Node, expectNames: ReadonlySet<string>) {
  if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return;
  const name = ts.isPropertyAccessExpression(node)
    ? node.name.text
    : ts.isStringLiteralLike(node.argumentExpression)
      ? node.argumentExpression.text
      : undefined;
  if (name !== "resolves" && name !== "rejects" && name !== "toThrow" && name !== "toThrowError") return;

  let assertion = unwrapExpression(node.expression);
  if (ts.isPropertyAccessExpression(assertion) && assertion.name.text === "not")
    assertion = unwrapExpression(assertion.expression);
  if (!ts.isCallExpression(assertion)) return;
  const callee = unwrapExpression(assertion.expression);
  if (!ts.isIdentifier(callee) || !expectNames.has(callee.text)) return;
  if (name === "resolves" || name === "rejects") return `.${name}`;

  const callback = assertion.arguments[0] && unwrapExpression(assertion.arguments[0]);
  if (
    callback &&
    (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) &&
    ts.getModifiers(callback)?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)
  ) {
    return `async ${name}`;
  }
}

function checkUnusedWorkspaceDependencies(sources: readonly IndexedFile[], workspace: WorkspaceNode, report: Report) {
  const usedPackages = new Set<string>();
  for (const source of sources) {
    if (isTestHelper(source.file)) continue;
    for (const { moduleSpecifier } of source.dependencies) {
      usedPackages.add(modulePackageName(moduleSpecifier));
    }
  }
  for (const dep of workspace.dependencies) {
    if (!dep.startsWith("@iam/") || usedPackages.has(dep)) continue;
    report(
      "unused-production-dependency",
      workspace.manifestPath,
      dependencyLine(workspace.manifestText, dep),
      `No production source imports or re-exports "${dep}". Move it to devDependencies for test use or remove it.`,
    );
  }
}

function checkBrowserDependencies(
  sources: readonly IndexedFile[],
  workspace: WorkspaceNode,
  aliases: readonly PathAlias[],
  report: Report,
) {
  const contracts = browserContracts.get(workspace.name ?? "");
  for (const source of sources) {
    if (isTestHelper(source.file)) continue;
    for (const { declaration, moduleSpecifier } of source.dependencies) {
      const pkg = modulePackageName(moduleSpecifier);
      const localTarget = isRelative(moduleSpecifier)
        ? posix.join(posix.dirname(source.file), moduleSpecifier)
        : resolveAliasTarget(workspace, moduleSpecifier, aliases);
      const isExternalSource = localTarget !== undefined && !isAtOrBelow(localTarget, workspace.directory);
      if (!isExternalSource && (!pkg.startsWith("@iam/") || contracts?.has(pkg))) continue;
      report(
        "browser-dependency-boundary",
        source.file,
        lineOf(source.sourceFile, declaration),
        `Browser modules may only ${depOp(declaration)} their own sources and assigned workspace contracts, received "${moduleSpecifier}".`,
      );
    }
  }
}

function frontendLocation(file: string, sourceRoot: string) {
  const path = file.slice(sourceRoot.length + 1);
  const parts = path.split("/");
  const [directory, slice] = parts;
  const layer = path === "main.tsx" ? "entry" : slice !== undefined && directory !== "entry" ? directory : undefined;
  return { path, parts, layer, slice };
}

function checkFrontendSourceSyntax(
  file: string,
  sourceFile: ts.SourceFile,
  isFeatureInterface: boolean,
  report: Report,
) {
  const namespaceImports = new Set<string>();
  if (isFeatureInterface) {
    for (const statement of sourceFile.statements) {
      if (
        ts.isImportDeclaration(statement) &&
        statement.importClause?.namedBindings &&
        ts.isNamespaceImport(statement.importClause.namedBindings)
      ) {
        namespaceImports.add(statement.importClause.namedBindings.name.text);
      }
    }
  }

  const visit = (node: ts.Node) => {
    if (isModuleLoad(node)) {
      const [specifier] = node.arguments;
      if (!specifier || !ts.isStringLiteralLike(unwrapExpression(specifier))) {
        report(
          "frontend-module-matrix",
          file,
          lineOf(sourceFile, node),
          "Use a literal module specifier in import() and require().",
        );
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "glob" &&
      ts.isMetaProperty(node.expression.expression)
    ) {
      report(
        "frontend-module-matrix",
        file,
        lineOf(sourceFile, node),
        "Use explicit static imports instead of import.meta.glob().",
      );
    }
    if (isFeatureInterface && ts.isExportDeclaration(node)) {
      const reexportsNamespace =
        !node.exportClause ||
        ts.isNamespaceExport(node.exportClause) ||
        (!node.moduleSpecifier &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.some((element) =>
            namespaceImports.has((element.propertyName ?? element.name).text),
          ));
      if (reexportsNamespace) {
        report(
          "frontend-feature-privacy",
          file,
          lineOf(sourceFile, node),
          "Use explicit named exports in a feature Named Interface.",
        );
      }
    }
    if (isFeatureInterface && ts.isExportAssignment(node)) {
      const exported = unwrapExpression(node.expression);
      if (ts.isIdentifier(exported) && namespaceImports.has(exported.text)) {
        report(
          "frontend-feature-privacy",
          file,
          lineOf(sourceFile, node),
          "Use explicit named exports in a feature Named Interface.",
        );
      }
    }
    if (
      isFeatureInterface &&
      ts.isVariableStatement(node) &&
      node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      for (const declaration of node.declarationList.declarations) {
        if (!declaration.initializer) continue;
        const exported = unwrapExpression(declaration.initializer);
        if (ts.isIdentifier(exported) && namespaceImports.has(exported.text)) {
          report(
            "frontend-feature-privacy",
            file,
            lineOf(sourceFile, declaration),
            "Use explicit named exports in a feature Named Interface.",
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

function checkModularFrontend(
  sources: readonly IndexedFile[],
  sourceRoot: string,
  workspace: WorkspaceNode,
  aliases: readonly PathAlias[],
  report: Report,
) {
  const appInterfaces = frontendAppInterfaces.get(workspace.name ?? "");
  const sourceFiles = new Set(sources.map(({ file }) => file));
  const graph = new Map<string, Map<string, number>>();
  const frontendSourceFile = /\.[cm]?[jt]sx?$/u;
  const barrelFile = /^index\.[cm]?[jt]sx?$/u;

  for (const { file, sourceFile, dependencies } of sources) {
    const { layer, parts, slice } = frontendLocation(file, sourceRoot);
    const allowedLayers = layer === undefined ? undefined : frontendDependencies.get(layer);
    const edges = new Map<string, number>();
    graph.set(file, edges);

    if (!allowedLayers && frontendSourceFile.test(file)) {
      report("frontend-module-matrix", file, 1, "Place frontend source under a known layer or in main.tsx.");
    }
    if (layer === "pages" && parts.slice(1, -1).some((part) => part === "_components" || part === "_hooks")) {
      report(
        "frontend-page-naming",
        file,
        1,
        "Use components/ and hooks/ instead of legacy _components/ or _hooks/ directories.",
      );
    }
    if (layer === "features" && parts.length < 3) {
      report(
        "frontend-feature-privacy",
        file,
        1,
        "Place feature modules inside features/<domain>/ instead of directly under features/.",
      );
    } else if (layer === "features" && parts.length === 3 && barrelFile.test(posix.basename(file))) {
      report("frontend-feature-privacy", file, 1, "Expose focused Named Interfaces instead of a feature barrel.");
    }

    const isFeatureInterface = layer === "features" && parts.length === 3 && frontendSourceFile.test(file);
    checkFrontendSourceSyntax(file, sourceFile, isFeatureInterface, report);

    for (const { declaration, moduleSpecifier } of dependencies) {
      const line = lineOf(sourceFile, declaration);
      const pkg = modulePackageName(moduleSpecifier);
      if (layer !== undefined && frontendNonUiLayers.has(layer) && (pkg === "antd" || pkg.startsWith("@ant-design/"))) {
        report("frontend-framework-boundary", file, line, `Keep "${moduleSpecifier}" in a UI layer.`);
      }
      if (pkg.startsWith("@trpc/") && !(workspace.name === "@iam/admin" && (layer === "services" || layer === "lib"))) {
        report(
          "frontend-framework-boundary",
          file,
          line,
          `Use Admin services/ or lib/ to import "${moduleSpecifier}".`,
        );
      }

      const cleanSpecifier = moduleSpecifier.split(/[?#]/u, 1)[0] ?? moduleSpecifier;
      const candidate = isRelative(cleanSpecifier)
        ? posix.join(posix.dirname(file), cleanSpecifier)
        : resolveAliasTarget(workspace, cleanSpecifier, aliases);
      if (candidate === undefined) continue;
      if (!isAtOrBelow(candidate, sourceRoot)) {
        report(
          "frontend-module-matrix",
          file,
          line,
          `Keep frontend production imports inside "${sourceRoot}": "${moduleSpecifier}".`,
        );
        continue;
      }

      const targetFile = resolveSourceFile(candidate, sourceFiles);
      if (targetFile !== undefined && !edges.has(targetFile)) edges.set(targetFile, line);

      const resolvedPath = targetFile ?? candidate;
      const target = frontendLocation(resolvedPath, sourceRoot);

      if (allowedLayers && (target.layer === undefined || !allowedLayers.includes(target.layer))) {
        report("frontend-module-matrix", file, line, `Invalid frontend layer dependency: "${moduleSpecifier}".`);
      } else if (layer === "pages" && target.layer === "pages" && slice !== target.slice) {
        report(
          "frontend-module-matrix",
          file,
          line,
          `Keep page dependencies within the same slice: "${moduleSpecifier}".`,
        );
      } else if (
        (layer === "pages" || layer === "features") &&
        target.layer === "app" &&
        !appInterfaces?.has(target.path)
      ) {
        report("frontend-module-matrix", file, line, `Use a public app interface instead of "${moduleSpecifier}".`);
      }

      const sameFeature = layer === "features" && slice === target.slice;
      if (
        target.layer === "features" &&
        !sameFeature &&
        (target.parts.length !== 3 || targetFile === undefined || !frontendSourceFile.test(targetFile))
      ) {
        report(
          "frontend-feature-privacy",
          file,
          line,
          `Use a feature Named Interface instead of "${moduleSpecifier}".`,
        );
      }
    }
  }

  checkFrontendImportCycles(graph, sourceRoot, report);
}

function checkFrontendImportCycles(
  graph: ReadonlyMap<string, ReadonlyMap<string, number>>,
  sourceRoot: string,
  report: Report,
) {
  const importers = new Map<string, string[]>();
  for (const [file, edges] of graph) {
    for (const target of edges.keys()) {
      const incoming = importers.get(target);
      if (incoming) incoming.push(file);
      else importers.set(target, [file]);
    }
  }

  for (const start of importers.keys()) {
    const canReachStart = new Set([start]);
    const collectCycleCandidatesFromStart = (file: string) => {
      for (const importer of importers.get(file) ?? []) {
        if (compareText(importer, start) < 0 || canReachStart.has(importer)) continue;
        canReachStart.add(importer);
        collectCycleCandidatesFromStart(importer);
      }
    };
    collectCycleCandidatesFromStart(start);

    const path = new Set<string>();
    const visit = (file: string) => {
      path.add(file);
      for (const [target, line] of graph.get(file) ?? []) {
        if (target === start) {
          const cycle = [...path, start].map((member) => member.slice(sourceRoot.length + 1)).join(" -> ");
          report("frontend-import-cycle", file, line, `Import cycle: ${cycle}.`);
        } else if (canReachStart.has(target) && !path.has(target)) {
          visit(target);
        }
      }
      path.delete(file);
    };
    visit(start);
  }
}

function checkWorkspaceSourceDependencies(
  sources: readonly IndexedFile[],
  sourceRoot: string,
  workspace: WorkspaceNode,
  aliases: readonly PathAlias[],
  report: Report,
) {
  const prodDeps = new Set(workspace.productionDependencies);
  for (const source of sources) {
    for (const { declaration, moduleSpecifier } of source.dependencies) {
      const line = lineOf(source.sourceFile, declaration);
      if (isRelative(moduleSpecifier)) {
        const target = posix.join(posix.dirname(source.file), moduleSpecifier);
        if (!isAtOrBelow(target, sourceRoot)) {
          report(
            "workspace-relative-import",
            source.file,
            line,
            `Relative dependency "${moduleSpecifier}" leaves the workspace source root "${sourceRoot}".`,
          );
        }
        continue;
      }
      const aliasTarget = resolveAliasTarget(workspace, moduleSpecifier, aliases);
      if (aliasTarget !== undefined) {
        if (!isAtOrBelow(aliasTarget, workspace.directory)) {
          report(
            "workspace-relative-import",
            source.file,
            line,
            `Path alias "${moduleSpecifier}" resolves to "${aliasTarget}" outside workspace "${workspace.directory}".`,
          );
        }
        continue;
      }
      if (isTestHelper(source.file) || isBuiltin(moduleSpecifier) || moduleSpecifier === "bun") continue;
      const pkg = modulePackageName(moduleSpecifier);
      if (
        source.file === "packages/contracts-directory/src/admin-router.generated.ts" &&
        pkg === "@trpc/server" &&
        !hasValueDependency(declaration)
      )
        continue;
      if (pkg !== workspace.name && !prodDeps.has(pkg)) {
        report(
          "undeclared-production-dependency",
          source.file,
          line,
          `Declare "${pkg}" as a production dependency in "${workspace.manifestPath}" to use "${moduleSpecifier}".`,
        );
      }
    }
  }
}

function resolveBackendDependencies(source: IndexedFile, resolveModules: BackendModuleResolver) {
  return source.dependencies.flatMap((dependency) => {
    const targets = resolveModules(source.file, dependency.moduleSpecifier);
    return (targets.length === 0 ? [undefined] : targets).map((resolved) => ({ ...dependency, resolved }));
  });
}

function checkModularBackend(sources: readonly IndexedFile[], resolveModules: BackendModuleResolver, report: Report) {
  const dbPath = `${backendSource}/platform/db`;
  const httpPath = `${backendSource}/platform/http`;
  const sourceFiles = new Set(sources.map(({ file }) => file));
  for (const file of namedInterfaceFiles) {
    if (!sourceFiles.has(file)) report("named-interface-file", file, 1, "Registered Named Interface file is missing.");
  }

  for (const source of sources) {
    const { file, sourceFile } = source;
    checkBackendSourceSyntax(file, sourceFile, report);
    const [owner = "", role = "", ...surfacePath] = file.slice(backendSource.length + 1).split("/");
    const allowedOwners = backendDependencies.get(owner);
    if (!allowedOwners) {
      report("backend-module-matrix", file, 1, "Unknown top-level backend owner.");
      continue;
    }

    const businessModule = owner !== "entry" && owner !== "surfaces" && owner !== "platform";
    const surface = owner === "surfaces";
    const bootstrap = file === `${backendSource}/surfaces/${role}/bootstrap.ts`;
    if (!surface && owner !== "entry" && file === `${backendSource}/${owner}/index.ts`) {
      report("named-interface-privacy", file, 1, "Expose focused Named Interfaces instead of a module root barrel.");
    }
    if (file.endsWith(".port.ts")) {
      report(
        "backend-port-hygiene",
        file,
        1,
        "Use the owning module's interface. Reserve ports for multiple adapters.",
      );
    }
    if (
      surface &&
      (surfacePath.slice(0, -1).some((part) => forbiddenSurfaceDirectories.has(part)) ||
        /\.(?:port|repository|service|use-case)\.ts$/u.test(file))
    ) {
      report("surface-adapter-purity", file, 1, "Keep business logic and storage in their owning backend modules.");
    }

    for (const { declaration, moduleSpecifier, resolved } of resolveBackendDependencies(source, resolveModules)) {
      const line = lineOf(sourceFile, declaration);
      const target = resolved === undefined ? "" : normalizeModuleTarget(resolved);
      const npmPackage = modulePackageName(moduleSpecifier);

      if (businessModule && (backendHttpPackages.has(npmPackage) || isAtOrBelow(target, httpPath))) {
        report("backend-http-boundary", file, line, `Use a framework-neutral interface: "${moduleSpecifier}".`);
      }
      if (
        surface &&
        (surfaceStoragePackages.has(npmPackage) ||
          isAtOrBelow(target, `${dbPath}/schema`) ||
          isAtOrBelow(target, `${dbPath}/relations`) ||
          target === `${dbPath}/sql` ||
          target === `${dbPath}/query-utils` ||
          (!bootstrap && isAtOrBelow(target, dbPath)))
      ) {
        report("surface-adapter-purity", file, line, `Use the owning module's operation: "${moduleSpecifier}".`);
      }
      if (!isAtOrBelow(target, backendSource)) continue;

      const [targetOwner = "", targetRole] = target.slice(backendSource.length + 1).split("/");
      const sameOwner = owner === targetOwner && (owner !== "surfaces" || role === targetRole);
      const targetFile = resolved === undefined ? undefined : resolveSourceFile(resolved, sourceFiles);
      if (!sameOwner && resolved !== undefined) {
        if (!targetFile || targetFile.split("/").includes("internal") || !namedInterfaceFiles.has(targetFile)) {
          report(
            "named-interface-privacy",
            file,
            line,
            `Use a Named Interface for "${moduleSpecifier}" (resolved to "${targetFile ?? resolved}").`,
          );
        }
      }
      const allowed =
        owner === "entry"
          ? targetOwner === "surfaces" && targetRole === stripExt(role)
          : owner === "protocols" && targetOwner === "directory"
            ? targetFile !== undefined && protocolDirectoryNamedInterfaces.has(targetFile)
            : sameOwner || allowedOwners.includes(targetOwner);
      if (!allowed) {
        report("backend-module-matrix", file, line, `Invalid backend dependency: "${moduleSpecifier}".`);
      }
    }
  }
}

function resolveSourceFile(target: string, sourceFiles: ReadonlySet<string>) {
  if (sourceFiles.has(target)) return target;
  const stem = stripExt(target);
  if (stem !== target) {
    const extension = target.slice(stem.length);
    const replacements = sourceExtensionSubstitutions[extension] ?? [];
    return replacements.map((suffix) => stem + suffix).find((file) => sourceFiles.has(file));
  }
  const directory = target.replace(/\/+$/u, "");
  return [target, `${directory}/index`]
    .flatMap((path) => sourceExtensions.map((extension) => path + extension))
    .find((file) => sourceFiles.has(file));
}

function checkBackendSourceSyntax(file: string, sourceFile: ts.SourceFile, report: Report) {
  const explicitExports = namedInterfaceFiles.has(file) && !wildcardExportExceptions.has(file);
  const namespaceImports = new Set<string>();
  if (explicitExports) {
    for (const statement of sourceFile.statements) {
      if (
        ts.isImportDeclaration(statement) &&
        statement.importClause?.namedBindings &&
        ts.isNamespaceImport(statement.importClause.namedBindings)
      ) {
        namespaceImports.add(statement.importClause.namedBindings.name.text);
      }
    }
  }
  const visit = (node: ts.Node) => {
    if (isModuleLoad(node)) {
      const [specifier] = node.arguments;
      if (!specifier || !ts.isStringLiteralLike(unwrapExpression(specifier))) {
        report(
          "named-interface-privacy",
          file,
          lineOf(sourceFile, node),
          "Use a literal module specifier in import() and require().",
        );
      }
    }
    if (explicitExports && ts.isExportDeclaration(node)) {
      const reexportsNamespace =
        !node.exportClause ||
        ts.isNamespaceExport(node.exportClause) ||
        (!node.moduleSpecifier &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.some((element) =>
            namespaceImports.has((element.propertyName ?? element.name).text),
          ));
      if (reexportsNamespace) {
        report(
          "named-interface-exports",
          file,
          lineOf(sourceFile, node),
          "List the Named Interface's exports explicitly.",
        );
      }
    }
    if (explicitExports && ts.isExportAssignment(node)) {
      const exported = unwrapExpression(node.expression);
      if (ts.isIdentifier(exported) && namespaceImports.has(exported.text)) {
        report(
          "named-interface-exports",
          file,
          lineOf(sourceFile, node),
          "List the Named Interface's exports explicitly.",
        );
      }
    }
    if (
      explicitExports &&
      ts.isVariableStatement(node) &&
      node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      for (const declaration of node.declarationList.declarations) {
        if (!declaration.initializer) continue;
        const exported = unwrapExpression(declaration.initializer);
        if (ts.isIdentifier(exported) && namespaceImports.has(exported.text)) {
          report(
            "named-interface-exports",
            file,
            lineOf(sourceFile, declaration),
            "List the Named Interface's exports explicitly.",
          );
        }
      }
    }
    if (ts.isIdentifier(node) && node.text === "mapUnitOfWork") {
      report("backend-port-hygiene", file, lineOf(sourceFile, node), "Pass the shared SourceTx directly.");
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

function checkBackendModuleBoundaries(
  sources: readonly IndexedFile[],
  resolveModules: BackendModuleResolver,
  report: Report,
) {
  for (const source of sources) {
    const { file, sourceFile } = source;
    const auth = isAtOrBelow(file, authSource) || file === authEntry;
    const oidc = isAtOrBelow(file, oidcSource);
    const customSso = isAtOrBelow(file, customSsoSource);
    const customSsoAuth = customSso && customSsoAuthModules.has(stripExt(file.slice(customSsoSource.length + 1)));
    const continuation = oidc && oidcContinuationModules.has(stripExt(file.slice(oidcSource.length + 1)));
    const ownsRoleAssignmentAccess = roleAssignmentSchemaOwners.some((dir) => isAtOrBelow(file, dir));
    const canReadRoleAssignments =
      ownsRoleAssignmentAccess ||
      ["core/index.ts", "public.ts", "role-assignments.ts"].some(
        (schemaFile) => file === `${roleAssignmentSchema}/${schemaFile}`,
      );
    const canReadAggregateSchema =
      file === `${roleAssignmentSchema}/index.ts` ||
      isAtOrBelow(file, `${backendSource}/platform/db/relations`) ||
      file === `${backendSource}/platform/db/schema-export-contract.typecheck.ts`;
    const roleAssignmentBindings = new Set<string>();
    for (const { declaration, moduleSpecifier, resolved } of resolveBackendDependencies(source, resolveModules)) {
      if (!resolved) continue;
      const target = normalizeModuleTarget(resolved);
      const line = lineOf(sourceFile, declaration);
      if ((oidc && isAtOrBelow(target, customSsoSource)) || (customSso && isAtOrBelow(target, oidcSource))) {
        report(
          "protocol-dependency-boundary",
          file,
          line,
          `OIDC and Custom SSO must remain independent: "${moduleSpecifier}".`,
        );
      }
      if (auth && isAtOrBelow(target, oidcSource) && target !== oidcWechatQrModule) {
        report(
          "oidc-continuation-boundary",
          file,
          line,
          `Auth may only ${depOp(declaration)} the OIDC WeChat QR continuation module ("protocols/oidc/wechat-qr"): "${moduleSpecifier}".`,
        );
      }
      if (
        continuation &&
        isAtOrBelow(target, oidcSource) &&
        !oidcContinuationModules.has(target.slice(oidcSource.length + 1))
      ) {
        report(
          "oidc-continuation-boundary",
          file,
          line,
          `OIDC continuation must remain independent of the full OIDC runtime: "${moduleSpecifier}".`,
        );
      }
      if (auth && isAtOrBelow(target, customSsoSource) && target !== `${customSsoSource}/auth`) {
        report(
          "custom-sso-auth-boundary",
          file,
          line,
          `Auth may only ${depOp(declaration)} the Custom SSO auth interface ("protocols/custom-sso/auth"): "${moduleSpecifier}".`,
        );
      }
      if (
        customSsoAuth &&
        isAtOrBelow(target, customSsoSource) &&
        !customSsoAuthModules.has(target.slice(customSsoSource.length + 1))
      ) {
        report(
          "custom-sso-auth-boundary",
          file,
          line,
          `The Custom SSO auth interface must remain independent of the full Custom SSO runtime: "${moduleSpecifier}".`,
        );
      }
      const dedicatedSchema =
        target === `${roleAssignmentSchema}/role-assignments` ||
        target === `${roleAssignmentSchema}/core/role-assignments`;
      if (dedicatedSchema && !canReadRoleAssignments) {
        report(
          "role-resolution-owner",
          file,
          line,
          `Only Role Assignment Resolver, Admin Role Management and formal initialization source owners may ${depOp(declaration)} the dedicated Role Assignment schema: "${moduleSpecifier}".`,
        );
      }
      if (!canReadAggregateSchema && (target === roleAssignmentSchema || target === `${roleAssignmentSchema}/core`)) {
        report(
          "role-resolution-owner",
          file,
          line,
          `Use "@backend/platform/db/schema/public" instead of the aggregate database schema entry that re-exports Role Assignments: "${moduleSpecifier}".`,
        );
      }
      if (dedicatedSchema && ownsRoleAssignmentAccess) {
        if (ts.isExportDeclaration(declaration) && exportsRoleAssignments(declaration.exportClause)) {
          report("named-interface-exports", file, line, "Keep the Role Assignment table private to its schema owners.");
        }
        collectRoleAssignmentBindings(declaration, roleAssignmentBindings);
      }
    }
    if (roleAssignmentBindings.size > 0) {
      for (const statement of sourceFile.statements) {
        if (
          ts.isExportDeclaration(statement) &&
          !statement.moduleSpecifier &&
          statement.exportClause &&
          ts.isNamedExports(statement.exportClause) &&
          statement.exportClause.elements.some((element) =>
            roleAssignmentBindings.has((element.propertyName ?? element.name).text),
          )
        ) {
          report(
            "named-interface-exports",
            file,
            lineOf(sourceFile, statement),
            "Keep the Role Assignment table private to its schema owners.",
          );
        }
      }
    }
  }
}

function exportsRoleAssignments(clause: ts.ExportDeclaration["exportClause"]) {
  return (
    !clause ||
    ts.isNamespaceExport(clause) ||
    clause.elements.some((element) => (element.propertyName ?? element.name).text === "roleAssignments")
  );
}

function collectRoleAssignmentBindings(declaration: DependencyDecl, bindings: Set<string>) {
  if (ts.isImportEqualsDeclaration(declaration)) {
    bindings.add(declaration.name.text);
  } else if (ts.isImportDeclaration(declaration)) {
    const imports = declaration.importClause?.namedBindings;
    if (imports && ts.isNamespaceImport(imports)) {
      bindings.add(imports.name.text);
    } else if (imports) {
      for (const element of imports.elements) {
        if ((element.propertyName ?? element.name).text === "roleAssignments") bindings.add(element.name.text);
      }
    }
  }
}

function checkProductionDependencies(graph: WorkspaceGraph, workspaces: readonly WorkspaceNode[], report: Report) {
  for (const workspace of workspaces) {
    for (const dep of workspace.productionDependencies) {
      const target = graph.byName.get(dep);
      const line = dependencyLine(workspace.manifestText, dep);
      const fail = (ruleId: string) =>
        report(
          ruleId,
          workspace.manifestPath,
          line,
          `Forbidden production dependency: ${workspace.name ?? workspace.directory} -> ${dep}.`,
        );

      if (dep === "@iam/test-support" || target?.iamWorkspace?.kind === "test-support") fail("test-support-ownership");
      if (target && target !== workspace && isApp(target)) fail("app-dependency-boundary");
      const contracts = browserContracts.get(workspace.name ?? "");
      if (contracts && dep.startsWith("@iam/") && !contracts.has(dep)) fail("browser-dependency-boundary");
      const iamDependency = dep.startsWith("@iam/");
      if (workspace.name === "@iam/gateway-apisix" && iamDependency && dep !== "@iam/contracts-core") {
        fail("gateway-dependency-boundary");
      }
      if (!workspace.name || !contractWorkspaces.has(workspace.name)) continue;
      if (workspace.name !== "@iam/contracts-core" && dep === "@iam/contracts-core") continue;
      if (
        iamDependency ||
        contractServerDependencies.has(dep) ||
        dep.startsWith("@hono/") ||
        dep.startsWith("@trpc/")
      ) {
        fail("contracts-dependency-boundary");
      }
    }
  }
}

type DockerStage = {
  workdir: string;
  dependencies: Set<DockerStage>;
  contextSources: Set<string>;
  testSupportPaths: Set<string>;
  testSupportImports: Array<{ line: number; source?: string }>;
};

function readDockerStages(dockerfile: string, testSupportDir: string | undefined) {
  const stages: DockerStage[] = [];
  const namedStages = new Map<string, DockerStage>();
  const findCopyStage = (ref: string) =>
    namedStages.get(ref.toLowerCase()) ?? (/^\d+$/u.test(ref) ? stages[Number(ref)] : undefined);
  const contextTestSupportPaths = testSupportDir ? [posix.resolve("/", testSupportDir)] : [];
  let stage: DockerStage | undefined;

  for (const instruction of dockerfile.matchAll(/^[^\S\n]*([a-z]+)[^\S\n]+((?:[^\n]*\\\r?\n)*[^\n]*)/gimu)) {
    const [, command = "", rawArgs = ""] = instruction;
    const operation = command.toUpperCase();
    const args = rawArgs.replaceAll(/\\\r?\n/gu, " ").trim();
    const line = dockerfile.slice(0, instruction.index).split("\n").length;

    if (operation === "FROM") {
      const [, image, alias] = /^(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?$/iu.exec(args) ?? [];
      if (!image) continue;
      const base = namedStages.get(image.toLowerCase());
      stage = {
        workdir: base?.workdir ?? "/",
        dependencies: new Set(base ? [base] : []),
        contextSources: new Set(),
        testSupportPaths: new Set(base?.testSupportPaths),
        testSupportImports: base?.testSupportPaths.size ? [{ line }] : [],
      };
      stages.push(stage);
      if (alias) namedStages.set(alias.toLowerCase(), stage);
    } else if (stage && operation === "WORKDIR") {
      stage.workdir = posix.resolve(stage.workdir, args);
    } else if (stage && operation === "COPY") {
      const [, options = "", operands] = /^((?:--\S+\s+)*)(.+)$/u.exec(args) ?? [];
      if (!operands) continue;
      const from = /(?:^|\s)--from=(\S+)/u.exec(options)?.[1];
      const sourceStage = from ? findCopyStage(from) : undefined;
      if (sourceStage) stage.dependencies.add(sourceStage);
      const paths = operands.startsWith("[") ? (JSON.parse(operands) as string[]) : operands.split(/\s+/u);
      const target = paths.pop();
      if (!target) continue;
      const destination = posix.resolve(stage.workdir, target);

      for (const path of paths) {
        const source = posix.resolve("/", path);
        if (!from) stage.contextSources.add(source.slice(1) || ".");
        const supportPaths = from ? (sourceStage?.testSupportPaths ?? []) : contextTestSupportPaths;
        let includesTestSupport = false;
        for (const supportPath of supportPaths) {
          const relative = posix.relative(source, supportPath);
          if (relative !== ".." && !relative.startsWith("../")) {
            stage.testSupportPaths.add(posix.join(destination, relative));
          } else if (isAtOrBelow(source, supportPath)) {
            stage.testSupportPaths.add(destination);
          } else {
            continue;
          }
          includesTestSupport = true;
        }
        if (includesTestSupport) stage.testSupportImports.push({ line, source: path });
      }
    }
  }
  return stages.at(-1);
}

function checkDockerBuildClosure(repoRoot: string, graph: WorkspaceGraph, report: Report) {
  const ruleId = "docker-build-closure";
  const testSupportDir = graph.byName.get("@iam/test-support")?.directory;
  for (const app of [...graph.byManifestPath.values()].filter(isApp)) {
    const file = `${app.directory}/Dockerfile`;
    const dockerFile = join(repoRoot, file);
    if (!existsSync(dockerFile)) continue;

    const runner = readDockerStages(readFileSync(dockerFile, "utf8"), testSupportDir);
    const buildCopySources = new Set(runner?.contextSources);
    const reachable = new Set(runner?.dependencies);
    for (const stage of reachable) {
      for (const dependency of stage.dependencies) reachable.add(dependency);
      for (const source of stage.contextSources) buildCopySources.add(source);
    }

    const imageName = app.name ?? `@iam/${posix.basename(app.directory)}`;
    for (const { line, source } of runner?.testSupportImports ?? []) {
      const transfer = source
        ? `copies test-support into its runner via "${source}"`
        : "includes test-support in its runner base";
      report(ruleId, file, line, `Docker image ${imageName} ${transfer}.`);
    }

    const mode = app.iamWorkspace?.kind === "frontend" ? "all" : "production";
    const closure = expandWorkspaceClosure(graph, [app.manifestPath], mode);
    for (const source of buildCopySources) {
      const manifestPath = `${source}/package.json`;
      if (source === "." || source === "packages" || source === "apps") {
        report(ruleId, file, 1, `Docker image ${imageName} must COPY each required workspace explicitly.`);
      } else if (graph.byManifestPath.has(manifestPath) && !closure.has(manifestPath)) {
        report(ruleId, file, 1, `Docker image ${imageName} copies "${source}/" outside its workspace closure.`);
      }
    }
    for (const manifestPath of closure) {
      const workspace = graph.byManifestPath.get(manifestPath);
      if (!workspace) continue;
      const directory = workspace.directory;
      if (
        buildCopySources.has(directory) ||
        (workspace === app && buildCopySources.has(manifestPath) && buildCopySources.has(`${directory}/src`))
      )
        continue;
      report(
        ruleId,
        file,
        1,
        `Docker image ${imageName} consumes ${workspace.name ?? directory} but does not COPY "${directory}/" from the workspace.`,
      );
    }
  }
}

function hasValueDependency(declaration: DependencyDecl) {
  if (ts.isImportTypeNode(declaration)) return false;
  if (ts.isImportEqualsDeclaration(declaration)) return !declaration.isTypeOnly;
  if (ts.isExportDeclaration(declaration)) {
    if (declaration.isTypeOnly) return false;
    if (!declaration.exportClause || !ts.isNamedExports(declaration.exportClause)) return true;
    const { elements } = declaration.exportClause;
    return elements.length === 0 || elements.some((el) => !el.isTypeOnly);
  }
  if (!ts.isImportDeclaration(declaration)) return true;
  const clause = declaration.importClause;
  if (!clause) return true;
  if (clause.isTypeOnly) return false;
  if (clause.name || (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings))) return true;
  const elements = clause.namedBindings?.elements;
  return elements !== undefined && (elements.length === 0 || elements.some((el) => !el.isTypeOnly));
}

const dependencyLine = (manifestText: string, name: string) =>
  manifestText.split("\n").findIndex((line) => line.includes(`"${name}"`)) + 1 || 1;
const depOp = (decl: DependencyDecl) => (ts.isExportDeclaration(decl) ? "re-export" : "import");
const isRelative = (spec: string) => /^\.{1,2}(?:\/|$)/u.test(spec);
const modulePackageName = (spec: string) => spec.split("/", spec.startsWith("@") ? 2 : 1).join("/");
const stripExt = (path: string) => path.replace(/\.[cm]?[jt]sx?$/u, "");
const normalizeModuleTarget = (path: string) => stripExt(path.replace(/\/+$/u, "")).replace(/\/index$/u, "");
const isAtOrBelow = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
const lineOf = (sf: ts.SourceFile, node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const compareViolations = (a: ArchitectureViolation, b: ArchitectureViolation) =>
  compareText(a.ruleId, b.ruleId) ||
  compareText(a.file, b.file) ||
  a.line - b.line ||
  compareText(a.message, b.message);

if (import.meta.main) {
  const repoRoot = resolve(process.argv[2] ?? join(import.meta.dirname, ".."));
  const violations = analyzeRepositoryArchitecture(repoRoot);
  if (violations.length === 0) {
    console.log("Architecture guard passed: no violations.");
  } else {
    console.error(
      `Architecture guard failed with ${violations.length} ${violations.length === 1 ? "violation" : "violations"}:`,
    );
    for (const v of violations) console.error(`- [${v.ruleId}] ${v.file}:${v.line} ${v.message}`);
    process.exitCode = 1;
  }
}
