import { createHash } from "node:crypto";
import { existsSync, globSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import process from "node:process";
import ts from "typescript";
import { backendSource, namedInterfaceFiles } from "./architecture-backend-interfaces.ts";
import { checkWorkspaceCycles } from "./architecture-cycles.ts";
import {
  checkGlobalReferences,
  forbiddenBackendCoreDependency,
  forbiddenContractPackage,
  forbiddenFrontendDomainPackage,
  forbiddenGatewayPackage,
  isAntDesign,
  isBackendCore,
  reactPackages,
} from "./architecture-purity.ts";
import {
  type ArchitectureViolation,
  compareText,
  createModuleResolver,
  type DependencyDecl,
  hasValueDependency,
  type IndexedFile,
  isAtOrBelow,
  isModuleLoad,
  isRelative,
  lineOf,
  loadWorkspaceSources,
  modulePackageName,
  normalizeModuleTarget,
  type Report,
  stripExt,
  unwrapExpression,
} from "./architecture-sources.ts";
import { analyzeEntrypointReachability, customSsoAuthModules, oidcContinuationModules } from "./entrypoint-audit.ts";
import { discoverIntegrationWorkspaces, validateIntegrationManifest } from "./test-resources/integration-selection.ts";
import {
  collectWorkspaceGraph,
  expandWorkspaceClosure,
  type WorkspaceGraph,
  type WorkspaceNode,
} from "./workspace-graph.ts";

export type { ArchitectureViolation } from "./architecture-sources.ts";

type ModuleResolver = (file: string, specifier: string) => string | undefined;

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
  [
    "app",
    ["app", "assets", "pages", "features", "components", "hooks", "services", "domain", "utils", "constants", "types"],
  ],
  [
    "pages",
    ["assets", "pages", "features", "components", "hooks", "services", "domain", "utils", "constants", "types"],
  ],
  ["features", ["assets", "features", "components", "hooks", "services", "domain", "utils", "constants", "types"]],
  ["components", ["assets", "components", "hooks", "domain", "utils", "constants", "types"]],
  ["hooks", ["hooks", "domain", "utils", "constants", "types"]],
  ["services", ["services", "lib", "domain", "utils", "constants", "types"]],
  ["lib", ["lib", "domain", "utils", "constants", "types"]],
  ["domain", ["domain", "constants", "types"]],
  ["utils", ["domain", "utils", "constants", "types"]],
  ["constants", ["constants", "types"]],
  ["types", ["types"]],
]);
const frontendNonReactLayers = new Set(["services", "lib", "domain", "utils", "constants", "types"]);
const frontendNonUiLayers = new Set([...frontendNonReactLayers, "hooks"]);

const gatewaySource = "apps/gateway/src";
const gatewayDependencies = new Map<string, readonly string[]>([
  ["entry", ["composition", "platform"]],
  ["composition", ["adapters", "application", "composition", "http", "platform"]],
  ["http", ["application", "http"]],
  ["adapters", ["adapters", "application", "domain"]],
  ["application", ["application", "domain"]],
  ["domain", ["domain"]],
  ["platform", ["platform"]],
]);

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
const databasePackages = new Set(["drizzle-orm", "postgres"]);
const forbiddenSurfaceDirectories = new Set(["composition", "services", "use-cases", "repositories", "domain"]);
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
    const resolveModules = createModuleResolver(repoRoot, workspace);
    const sources = loadWorkspaceSources(repoRoot, sourceRoot, resolveModules);
    checkUnusedWorkspaceDependencies(sources, workspace, report);
    if (workspace.iamWorkspace?.kind === "frontend") {
      checkBrowserDependencies(sources, workspace, report);
      checkModularFrontend(sources, sourceRoot, workspace, report);
      continue;
    }
    checkWorkspaceSourceDependencies(sources, sourceRoot, workspace, report);
    if (sourceRoot === backendSource) {
      resolveBackendModule = (file, specifier) => resolveModules(file, specifier)[0];
      checkModularBackend(sources, report);
      checkBackendModuleBoundaries(sources, report);
    } else if (sourceRoot === gatewaySource) {
      checkModularGateway(sources, report);
    } else if (workspace.directory.startsWith("packages/contracts-")) {
      checkWorkspaceCycles(sources, sourceRoot, "contracts", (path) => stripExt(path.split("/")[0] ?? ""), report);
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
  const patterns = ["e2e/system/src/**/*.{ts,tsx}", "scripts/__tests__/**/*.{ts,tsx}"];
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

function checkBrowserDependencies(sources: readonly IndexedFile[], workspace: WorkspaceNode, report: Report) {
  const contracts = browserContracts.get(workspace.name ?? "");
  for (const source of sources) {
    if (isTestHelper(source.file)) continue;
    for (const { declaration, moduleSpecifier, resolved: localTarget, line } of source.dependencies) {
      const pkg = modulePackageName(moduleSpecifier);
      const isExternalSource = localTarget !== undefined && !isAtOrBelow(localTarget, workspace.directory);
      if (!isExternalSource && (!pkg.startsWith("@iam/") || contracts?.has(pkg))) continue;
      report(
        "browser-dependency-boundary",
        source.file,
        line,
        `Browser modules may only ${depOp(declaration)} their own sources and assigned workspace contracts, received "${moduleSpecifier}".`,
      );
    }
  }
}

function frontendLocation(path: string) {
  const parts = path.split("/");
  const [directory, slice] = parts;
  const layer = path === "main.tsx" ? "entry" : slice !== undefined && directory !== "entry" ? directory : undefined;
  return { parts, layer, slice };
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
  report: Report,
) {
  checkWorkspaceCycles(
    sources,
    sourceRoot,
    "frontend",
    (path) => {
      const { layer, slice } = frontendLocation(path);
      if (layer === "pages" || layer === "features") return `${layer}/${slice}`;
      if (layer && layer !== "entry" && frontendDependencies.has(layer)) return layer;
    },
    report,
  );
  const barrelFile = /^index\.[cm]?[jt]sx?$/u;

  for (const { file, sourceFile, dependencies } of sources) {
    const { layer, parts, slice } = frontendLocation(file.slice(sourceRoot.length + 1));
    const allowedLayers = layer === undefined ? undefined : frontendDependencies.get(layer);
    if (!allowedLayers) {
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

    const isFeatureInterface = layer === "features" && parts.length === 3;
    checkFrontendSourceSyntax(file, sourceFile, isFeatureInterface, report);
    if (layer === "domain") checkGlobalReferences(sourceFile, "frontend-domain-purity", report);

    for (const { moduleSpecifier, resolved: candidate, targetFile, line } of dependencies) {
      const pkg = modulePackageName(moduleSpecifier);
      if (layer === "domain" && forbiddenFrontendDomainPackage(pkg)) {
        report("frontend-domain-purity", file, line, `Keep "${moduleSpecifier}" out of the frontend domain.`);
      }
      if (
        layer &&
        ((frontendNonUiLayers.has(layer) && isAntDesign(pkg)) ||
          (frontendNonReactLayers.has(layer) && reactPackages.has(pkg)))
      ) {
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

      const resolvedPath = targetFile ?? candidate;
      const target = frontendLocation(resolvedPath.slice(sourceRoot.length + 1));

      if (allowedLayers && (target.layer === undefined || !allowedLayers.includes(target.layer))) {
        report("frontend-module-matrix", file, line, `Invalid frontend layer dependency: "${moduleSpecifier}".`);
      } else if (layer === "pages" && target.layer === "pages" && slice !== target.slice) {
        report(
          "frontend-module-matrix",
          file,
          line,
          `Keep page dependencies within the same slice: "${moduleSpecifier}".`,
        );
      }

      const sameFeature = layer === "features" && slice === target.slice;
      if (target.layer === "features" && !sameFeature && (target.parts.length !== 3 || targetFile === undefined)) {
        report(
          "frontend-feature-privacy",
          file,
          line,
          `Use a feature Named Interface instead of "${moduleSpecifier}".`,
        );
      }
    }
  }
}

function gatewayLocation(path: string) {
  if (path === "main.ts") return { layer: "entry", module: "entry" };
  const [layer, adapter, file] = path.split("/");
  if (!layer || !adapter || layer === "entry" || !gatewayDependencies.has(layer)) return;
  if (layer === "adapters") return file ? { layer, module: `adapters/${adapter}` } : undefined;
  return { layer, module: layer };
}

function checkLiteralModuleLoads(file: string, sourceFile: ts.SourceFile, ruleId: string, report: Report) {
  const visit = (node: ts.Node) => {
    if (isModuleLoad(node)) {
      const [specifier] = node.arguments;
      if (!specifier || !ts.isStringLiteralLike(unwrapExpression(specifier))) {
        report(ruleId, file, lineOf(sourceFile, node), "Use a literal module specifier in import() and require().");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

function checkModularGateway(sources: readonly IndexedFile[], report: Report) {
  checkWorkspaceCycles(sources, gatewaySource, "gateway", (path) => gatewayLocation(path)?.module, report);
  for (const { file, sourceFile, dependencies } of sources) {
    checkLiteralModuleLoads(file, sourceFile, "gateway-module-matrix", report);
    const source = gatewayLocation(file.slice(gatewaySource.length + 1));
    if (!source) {
      report("gateway-module-matrix", file, 1, "Place gateway source under a known layer or in main.ts.");
      continue;
    }
    const allowed = gatewayDependencies.get(source.layer);
    const purityRule =
      source.layer === "domain"
        ? "gateway-domain-purity"
        : source.layer === "application"
          ? "gateway-application-purity"
          : undefined;
    if (purityRule) checkGlobalReferences(sourceFile, purityRule, report);
    for (const { moduleSpecifier, line, resolved, targetFile } of dependencies) {
      if (purityRule && forbiddenGatewayPackage(source.layer, modulePackageName(moduleSpecifier), moduleSpecifier)) {
        report(purityRule, file, line, `Keep "${moduleSpecifier}" out of gateway ${source.layer}.`);
      }
      if (!resolved) continue;
      const targetPath = targetFile ?? resolved;
      const target = isAtOrBelow(targetPath, gatewaySource)
        ? gatewayLocation(targetPath.slice(gatewaySource.length + 1))
        : undefined;
      if (
        !target ||
        !allowed?.includes(target.layer) ||
        (source.layer === "adapters" && target.layer === "adapters" && source.module !== target.module)
      ) {
        report("gateway-module-matrix", file, line, `Invalid gateway layer dependency: "${moduleSpecifier}".`);
      }
    }
  }
}

function checkWorkspaceSourceDependencies(
  sources: readonly IndexedFile[],
  sourceRoot: string,
  workspace: WorkspaceNode,
  report: Report,
) {
  const prodDeps = new Set(workspace.productionDependencies);
  const contracts = workspace.directory.startsWith("packages/contracts-");
  for (const source of sources) {
    if (contracts) {
      checkLiteralModuleLoads(source.file, source.sourceFile, "contracts-purity", report);
      if (source.file.endsWith(".type-contract.ts")) {
        report("contracts-purity", source.file, 1, "Keep type-contract files in __tests__/ or use a .test.ts suffix.");
      }
    }
    for (const { declaration, moduleSpecifier, resolved, line } of source.dependencies) {
      const pkg = modulePackageName(moduleSpecifier);
      if (
        source.file === "packages/contracts-directory/src/admin-router.generated.ts" &&
        pkg === "@trpc/server" &&
        !hasValueDependency(declaration)
      )
        continue;
      if (contracts && (pkg === workspace.name || forbiddenContractPackage(pkg))) {
        report(
          "contracts-purity",
          source.file,
          line,
          pkg === workspace.name
            ? `Use a relative import instead of the package's own export "${moduleSpecifier}".`
            : `Keep "${moduleSpecifier}" out of shared contracts.`,
        );
      }
      if (resolved && isRelative(moduleSpecifier)) {
        if (!isAtOrBelow(resolved, sourceRoot)) {
          report(
            "workspace-relative-import",
            source.file,
            line,
            `Relative dependency "${moduleSpecifier}" leaves the workspace source root "${sourceRoot}".`,
          );
        }
        continue;
      }
      if (resolved !== undefined) {
        if (!isAtOrBelow(resolved, workspace.directory)) {
          report(
            "workspace-relative-import",
            source.file,
            line,
            `Path alias "${moduleSpecifier}" resolves to "${resolved}" outside workspace "${workspace.directory}".`,
          );
        }
        continue;
      }
      if (isTestHelper(source.file) || isBuiltin(moduleSpecifier) || moduleSpecifier === "bun") continue;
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

function checkModularBackend(sources: readonly IndexedFile[], report: Report) {
  checkWorkspaceCycles(
    sources,
    backendSource,
    "backend",
    (path) => stripExt(path).split("/").slice(0, 2).join("/"),
    report,
  );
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
    }

    const core = isBackendCore(file);
    if (core) checkGlobalReferences(sourceFile, "backend-core-purity", report);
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

    for (const { moduleSpecifier, resolved, targetFile, line } of source.dependencies) {
      const target = resolved === undefined ? "" : normalizeModuleTarget(resolved);
      const npmPackage = modulePackageName(moduleSpecifier);

      if (
        (core && forbiddenBackendCoreDependency(npmPackage, target)) ||
        (owner === "protocols" && (databasePackages.has(npmPackage) || isAtOrBelow(target, dbPath)))
      ) {
        report("backend-core-purity", file, line, `Keep "${moduleSpecifier}" out of backend core and protocol logic.`);
      }
      if (businessModule && (backendHttpPackages.has(npmPackage) || isAtOrBelow(target, httpPath))) {
        report("backend-http-boundary", file, line, `Use a framework-neutral interface: "${moduleSpecifier}".`);
      }
      if (
        surface &&
        (databasePackages.has(npmPackage) ||
          isAtOrBelow(target, `${dbPath}/schema`) ||
          isAtOrBelow(target, `${dbPath}/relations`) ||
          target === `${dbPath}/sql` ||
          target === `${dbPath}/query-utils` ||
          (!bootstrap && isAtOrBelow(target, dbPath)))
      ) {
        report("surface-adapter-purity", file, line, `Use the owning module's operation: "${moduleSpecifier}".`);
      }
      if (!resolved || !isAtOrBelow(target, backendSource)) continue;

      const [targetOwner = "", targetRole] = target.slice(backendSource.length + 1).split("/");
      const targetPath = targetFile ?? resolved;
      const internal = targetPath.lastIndexOf("/internal/");
      if (internal >= 0 && !isAtOrBelow(file, targetPath.slice(0, internal))) {
        report(
          "backend-submodule-privacy",
          file,
          line,
          `Keep "${moduleSpecifier}" private to "${targetPath.slice(0, internal)}".`,
        );
      }
      if (!allowedOwners) continue;
      const sameOwner = owner === targetOwner && (owner !== "surfaces" || role === targetRole);
      if (!sameOwner && (!targetFile || internal >= 0 || !namedInterfaceFiles.has(targetFile))) {
        report(
          "named-interface-privacy",
          file,
          line,
          `Use a Named Interface for "${moduleSpecifier}" (resolved to "${targetPath}").`,
        );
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

function checkBackendModuleBoundaries(sources: readonly IndexedFile[], report: Report) {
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
    for (const { declaration, moduleSpecifier, resolved, line } of source.dependencies) {
      if (!resolved) continue;
      const target = normalizeModuleTarget(resolved);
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
  name: string;
  workdir: string;
  dependencies: Set<DockerStage>;
  contextSources: Set<string>;
  testSupportPaths: Set<string>;
  testSupportImports: Array<{ line: number; source?: string }>;
};

function readDockerStages(dockerfile: string, testSupportDir: string | undefined) {
  const stages: DockerStage[] = [];
  const globals = new Map<string, string>();
  const expand = (value: string) =>
    value.replace(
      /\$(?:\{(\w+)(?::-([^}]*))?\}|(\w+))/gu,
      (_, key, fallback, bare) => globals.get(key ?? bare) || fallback || "",
    );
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

    if (!stage && operation === "ARG") {
      const [, key, value] = /^(\w+)=(.*)$/u.exec(args) ?? [];
      if (key && value !== undefined) globals.set(key, expand(value.replace(/^(["'])(.*)\1$/u, "$2")));
    } else if (operation === "FROM") {
      const [, image, alias] = /^(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?$/iu.exec(args) ?? [];
      if (!image) continue;
      const base = namedStages.get(expand(image).toLowerCase());
      stage = {
        name: alias ?? String(stages.length),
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
      const sourceStage = from ? findCopyStage(expand(from)) : undefined;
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
  const terminals = new Set(stages);
  for (const stage of stages) {
    for (const dependency of stage.dependencies) terminals.delete(dependency);
  }
  return terminals;
}

function checkDockerBuildClosure(repoRoot: string, graph: WorkspaceGraph, report: Report) {
  const ruleId = "docker-build-closure";
  const testSupportDir = graph.byName.get("@iam/test-support")?.directory;
  for (const app of [...graph.byManifestPath.values()].filter(isApp)) {
    const file = `${app.directory}/Dockerfile`;
    const dockerFile = join(repoRoot, file);
    if (!existsSync(dockerFile)) continue;

    const terminals = readDockerStages(readFileSync(dockerFile, "utf8"), testSupportDir);
    if (!terminals.size) report(ruleId, file, 1, "Dockerfile has no terminal stage.");
    const mode = app.iamWorkspace?.kind === "frontend" ? "all" : "production";
    const closure = expandWorkspaceClosure(graph, [app.manifestPath], mode);
    for (const runner of terminals) {
      const buildCopySources = new Set(runner.contextSources);
      const reachable = new Set(runner.dependencies);
      for (const stage of reachable) {
        for (const dependency of stage.dependencies) reachable.add(dependency);
        for (const source of stage.contextSources) buildCopySources.add(source);
      }

      const imageName = `${app.name ?? app.directory} (${runner.name})`;
      for (const { line, source } of runner.testSupportImports) {
        const transfer = source
          ? `copies test-support into its runner via "${source}"`
          : "includes test-support in its runner base";
        report(ruleId, file, line, `Docker image ${imageName} ${transfer}.`);
      }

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
}

const dependencyLine = (manifestText: string, name: string) =>
  manifestText.split("\n").findIndex((line) => line.includes(`"${name}"`)) + 1 || 1;
const depOp = (decl: DependencyDecl) => (ts.isExportDeclaration(decl) ? "re-export" : "import");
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
