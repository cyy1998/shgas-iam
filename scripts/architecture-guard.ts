import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import process from "node:process";
import ts from "typescript";
import { analyzeEntrypointReachability, oidcContinuationModules } from "./entrypoint-audit.ts";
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
type SelfPackageExport = Readonly<{ prefix: string; suffix: string; target: string; exact: boolean }>;
type ModuleResolver = (file: string, specifier: string) => string | undefined;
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
const testFilePattern = /\.(?:spec|test)\.(?:ts|tsx|mts)$/u;
const e2eSourceUnitTests = new Set(["managed-iam-input.test.ts", "e2e-stubs-server.test.ts"]);
const runnerAgnosticTestSupportEntries = ["./external-test-resources", "./assertions"];
const contractWorkspaces = new Set(["@iam/contracts-core", "@iam/contracts-auth", "@iam/contracts-directory"]);
const contractServerDependencies = new Set(["hono", "drizzle-orm", "postgres", "ioredis"]);

const browserContracts = new Map<string, ReadonlySet<string>>([
  ["@iam/admin", new Set(["@iam/contracts-core", "@iam/contracts-directory"])],
  ["@iam/sso", new Set(["@iam/contracts-core", "@iam/contracts-auth"])],
]);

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
  `${backendSource}/surfaces/admin/services/role`,
  `${backendSource}/surfaces/ops/commands/initialization`,
];

const backendDependencies = new Map<string, readonly string[]>([
  ["entry", []],
  ["surfaces", ["directory", "documents", "identity", "platform", "protocols"]],
  ["documents", ["directory", "identity", "platform"]],
  ["protocols", ["directory", "identity", "platform"]],
  ["identity", ["directory", "platform"]],
  ["directory", ["platform"]],
  ["platform", []],
]);
const backendHttpPackages = new Set(["hono", "@hono/zod-openapi", "@trpc/server"]);
const surfaceStoragePackages = new Set(["drizzle-orm", "postgres"]);
const forbiddenSurfaceDirectories = new Set(["composition", "services", "use-cases", "repositories", "domain"]);
const convergedSurfaces = new Set<string>(["sso", "worker", "integration", "auth"]);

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
    const sources = loadWorkspaceSources(repoRoot, sourceRoot);
    checkUnusedWorkspaceDependencies(sources, workspace, report);
    if (workspace.iamWorkspace?.kind === "frontend") {
      checkBrowserDependencies(sources, workspace, aliases, report);
      continue;
    }
    checkWorkspaceSourceDependencies(sources, sourceRoot, workspace, aliases, report);
    if (sourceRoot === backendSource) {
      resolveBackendModule = createWorkspaceModuleResolver(workspace, aliases);
      checkModularBackend(sources, resolveBackendModule, report);
      checkBackendModuleBoundaries(sources, resolveBackendModule, report);
    }
  }
  checkProductionDependencies(graph, workspaces, report);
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

function extractExportTarget(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object") return undefined;
  const record = entry as Record<string, unknown>;
  for (const key of ["default", "import", "bun", "types"]) {
    const resolved = extractExportTarget(record[key]);
    if (resolved) return resolved;
  }
}

function readWorkspaceSelfExports(workspace: WorkspaceNode): SelfPackageExport[] {
  const packageName = workspace.name;
  if (!packageName) return [];
  const manifest = JSON.parse(workspace.manifestText) as { exports?: unknown };
  const exportsField = manifest.exports;
  if (typeof exportsField === "string") {
    return [{ prefix: packageName, suffix: "", target: exportsField, exact: true }];
  }
  if (!exportsField || typeof exportsField !== "object") return [];
  return Object.entries(exportsField).flatMap<SelfPackageExport>(([subpath, value]) => {
    const target = extractExportTarget(value);
    if (!target) return [];
    const fullSpec = subpath === "." ? packageName : `${packageName}${subpath.replace(/^\.\//u, "/")}`;
    const starIndex = fullSpec.indexOf("*");
    if (starIndex === -1) return [{ prefix: fullSpec, suffix: "", target, exact: true }];
    return [{ prefix: fullSpec.slice(0, starIndex), suffix: fullSpec.slice(starIndex + 1), target, exact: false }];
  });
}

function resolveSelfExportTarget(
  workspace: WorkspaceNode,
  specifier: string,
  selfExports: readonly SelfPackageExport[],
) {
  for (const { prefix, suffix, target, exact } of selfExports) {
    if (exact) {
      if (specifier === prefix) return posix.join(workspace.directory, target);
      continue;
    }
    if (
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix) &&
      specifier.length >= prefix.length + suffix.length
    ) {
      const matched = specifier.slice(prefix.length, suffix.length > 0 ? -suffix.length : undefined);
      return posix.join(workspace.directory, target.replace("*", matched));
    }
  }
}

function createWorkspaceModuleResolver(workspace: WorkspaceNode, aliases: readonly PathAlias[]): ModuleResolver {
  const selfExports = readWorkspaceSelfExports(workspace);
  return (file, specifier) =>
    resolveAliasTarget(workspace, specifier, aliases) ??
    resolveSelfExportTarget(workspace, specifier, selfExports) ??
    (isRelative(specifier) ? posix.join(posix.dirname(file), specifier) : undefined);
}

function loadWorkspaceSources(repoRoot: string, sourceRoot: string): IndexedFile[] {
  const root = join(repoRoot, sourceRoot);
  if (!existsSync(root)) return [];
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareText(a.name, b.name))) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!excludedDirs.has(entry.name)) walk(fullPath);
      } else if (entry.isFile() && /\.(?:ts|tsx|mts)$/u.test(entry.name) && !testFilePattern.test(entry.name)) {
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
      } else if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require"))
      ) {
        const [specifier] = node.arguments;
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

function checkBunAsyncAssertions(repoRoot: string, workspaces: readonly WorkspaceNode[], report: Report) {
  const patterns = ["e2e/system/src/**/*.ts"];
  for (const { directory, iamWorkspace } of workspaces) {
    if (iamWorkspace?.kind === "frontend" || directory === "apps/admin" || directory === "apps/sso") continue;
    patterns.push(
      `${directory}/test-integration/**/*.ts`,
      `${directory}/src/**/__tests__/**/*.ts`,
      `${directory}/src/**/*.test.ts`,
    );
  }
  for (const file of globSync(patterns, { cwd: repoRoot, exclude: ["**/node_modules"] })) {
    const sourceFile = ts.createSourceFile(file, readFileSync(join(repoRoot, file), "utf8"), ts.ScriptTarget.Latest);
    const visit = (node: ts.Node) => {
      const matcher = bannedBunAsyncMatcher(node);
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

function bannedBunAsyncMatcher(node: ts.Node) {
  if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return;
  const name = ts.isPropertyAccessExpression(node)
    ? node.name.text
    : ts.isStringLiteralLike(node.argumentExpression)
      ? node.argumentExpression.text
      : undefined;
  if (name !== "resolves" && name !== "rejects" && name !== "toThrow" && name !== "toThrowError") return;

  let assertion = node.expression;
  if (ts.isPropertyAccessExpression(assertion) && assertion.name.text === "not") assertion = assertion.expression;
  if (
    !ts.isCallExpression(assertion) ||
    !ts.isIdentifier(assertion.expression) ||
    assertion.expression.text !== "expect"
  )
    return;
  if (name === "resolves" || name === "rejects") return `.${name}`;

  let [callback] = assertion.arguments;
  while (callback && ts.isParenthesizedExpression(callback)) callback = callback.expression;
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

function checkModularBackend(sources: readonly IndexedFile[], resolveModule: ModuleResolver, report: Report) {
  const dbPath = `${backendSource}/platform/db`;
  const httpPath = `${backendSource}/platform/http`;
  for (const { file, sourceFile, dependencies } of sources) {
    const [owner = "", role = "", ...surfacePath] = file.slice(backendSource.length + 1).split("/");
    const allowedOwners = backendDependencies.get(owner);
    if (!allowedOwners) {
      report("backend-module-matrix", file, 1, "Unknown top-level backend owner.");
      continue;
    }

    const businessModule = owner !== "entry" && owner !== "surfaces" && owner !== "platform";
    const convergedSurface = owner === "surfaces" && convergedSurfaces.has(role);
    const bootstrap = file === `${backendSource}/surfaces/${role}/bootstrap.ts`;
    if (
      convergedSurface &&
      (surfacePath.slice(0, -1).some((part) => forbiddenSurfaceDirectories.has(part)) ||
        /\.(?:port|repository|service|use-case)\.ts$/u.test(file))
    ) {
      report("surface-adapter-purity", file, 1, "Keep business logic and storage in their owning backend modules.");
    }

    for (const { declaration, moduleSpecifier } of dependencies) {
      const line = lineOf(sourceFile, declaration);
      const resolved = resolveModule(file, moduleSpecifier);
      const target = resolved === undefined ? "" : normalizeModuleTarget(resolved);
      const npmPackage = modulePackageName(moduleSpecifier);

      if (businessModule && (backendHttpPackages.has(npmPackage) || isAtOrBelow(target, httpPath))) {
        report("backend-http-boundary", file, line, `Use a framework-neutral interface: "${moduleSpecifier}".`);
      }
      if (
        convergedSurface &&
        (surfaceStoragePackages.has(npmPackage) ||
          isAtOrBelow(target, `${dbPath}/schema`) ||
          isAtOrBelow(target, `${dbPath}/relations`) ||
          (!bootstrap && target === dbPath))
      ) {
        report("surface-adapter-purity", file, line, `Use the owning module's operation: "${moduleSpecifier}".`);
      }
      if (!isAtOrBelow(target, backendSource)) continue;

      const [targetOwner = "", targetRole] = target.slice(backendSource.length + 1).split("/");
      const sameOwner = owner === targetOwner && (owner !== "surfaces" || role === targetRole);
      const allowed =
        owner === "entry"
          ? targetOwner === "surfaces" && targetRole === stripExt(role)
          : sameOwner || allowedOwners.includes(targetOwner);
      if (!allowed) {
        report("backend-module-matrix", file, line, `Invalid backend dependency: "${moduleSpecifier}".`);
      }
    }
  }
}

function checkBackendModuleBoundaries(sources: readonly IndexedFile[], resolveModule: ModuleResolver, report: Report) {
  for (const { file, sourceFile, dependencies } of sources) {
    const auth = isAtOrBelow(file, authSource) || file === authEntry;
    const oidc = isAtOrBelow(file, oidcSource);
    const customSso = isAtOrBelow(file, customSsoSource);
    const continuation = oidc && oidcContinuationModules.has(stripExt(file.slice(oidcSource.length + 1)));
    const canReadRoleAssignments =
      roleAssignmentSchemaOwners.some((dir) => isAtOrBelow(file, dir)) ||
      ["core/index.ts", "public.ts", "role-assignments.ts"].some(
        (schemaFile) => file === `${roleAssignmentSchema}/${schemaFile}`,
      );
    const canReadAggregateSchema =
      file === `${roleAssignmentSchema}/index.ts` ||
      isAtOrBelow(file, `${backendSource}/platform/db/relations`) ||
      file === `${backendSource}/platform/db/schema-export-contract.typecheck.ts`;
    for (const { declaration, moduleSpecifier } of dependencies) {
      const resolved = resolveModule(file, moduleSpecifier);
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
      if (
        !canReadRoleAssignments &&
        (target === `${roleAssignmentSchema}/role-assignments` ||
          target === `${roleAssignmentSchema}/core/role-assignments`)
      ) {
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
