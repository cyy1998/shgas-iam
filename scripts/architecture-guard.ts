import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import process from "node:process";
import ts from "typescript";
import { analyzeEntrypointReachability } from "./entrypoint-audit.ts";
import { discoverIntegrationWorkspaces, validateIntegrationManifest } from "./test-resources/integration-selection.ts";
import {
  collectWorkspaceGraph,
  expandWorkspaceClosure,
  selectWorkspaces,
  type WorkspaceGraph,
  type WorkspaceNode,
} from "./workspace-graph.ts";

export type ArchitectureViolation = Readonly<{
  ruleId: string;
  file: string;
  line: number;
  message: string;
}>;

type DependencyDecl = ts.ImportDeclaration | ts.ExportDeclaration;
type IndexedFile = Readonly<{
  file: string;
  sourceFile: ts.SourceFile;
  dependencies: readonly { declaration: DependencyDecl; moduleSpecifier: string }[];
  typeReferences: readonly ts.TypeReferenceNode[];
}>;
type PathAlias = Readonly<{ prefix: string; target: string; exact: boolean }>;
type WorkspaceRule = Readonly<{
  ruleId: string;
  forbiddenPackages?: readonly string[];
  forbiddenScopes?: readonly string[];
  allowedPackages?: readonly string[];
}>;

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
const loginIntegrationPackages = ["bcrypt", "bcrypt-ts", "@cap.js/server", "pngjs"];
const publicApiForbiddenPackages = new Map<string, readonly string[]>([
  ["@iam/auth-api", ["@iam/delegation"]],
  ["@iam/sso-api", ["@iam/sms", "@iam/delegation", "@iam/jobs", "bullmq", ...loginIntegrationPackages]],
  ["@iam/integration-api", ["@iam/oidc", "@iam/custom-sso", ...loginIntegrationPackages]],
]);

const workspaceDependencyMatrix = new Map<string, WorkspaceRule>([
  ["@iam/api-core", { ruleId: "http-owner", forbiddenPackages: ["@iam/subject-access"] }],
  [
    "@iam/domain",
    {
      ruleId: "domain-owner",
      forbiddenPackages: ["@iam/db", "drizzle-orm", "hono"],
      forbiddenScopes: ["@hono"],
    },
  ],
  [
    "@iam/gateway-apisix",
    { ruleId: "gateway-dependency-boundary", forbiddenScopes: ["@iam"], allowedPackages: ["@iam/contracts-core"] },
  ],
  ...["core", "auth", "directory"].map(
    (domain) =>
      [
        `@iam/contracts-${domain}`,
        {
          ruleId: "contracts-dependency-boundary",
          forbiddenPackages: ["hono", "drizzle-orm", "postgres", "ioredis"],
          forbiddenScopes: ["@iam", "@hono", "@trpc"],
          allowedPackages: domain === "core" ? [] : ["@iam/contracts-core"],
        },
      ] as const,
  ),
  ["@iam/documents", { ruleId: "documents-owner", forbiddenPackages: ["hono"], forbiddenScopes: ["@hono"] }],
  [
    "@iam/runtime",
    {
      ruleId: "runtime-owner",
      forbiddenPackages: ["hono", "hono-pino", "@scalar/hono-api-reference"],
      forbiddenScopes: ["@iam", "@hono", "@trpc"],
      allowedPackages: ["@iam/contracts-core", "@iam/runtime"],
    },
  ],
  [
    "@iam/client-snapshot",
    { ruleId: "client-snapshot-owner", forbiddenPackages: ["@iam/db", "hono"], forbiddenScopes: ["@hono"] },
  ],
  ["@iam/oidc", { ruleId: "session-runtime-owner", forbiddenPackages: ["@iam/custom-sso", "@iam/db", "hono"] }],
  [
    "@iam/subject-access",
    {
      ruleId: "subject-access-owner",
      forbiddenPackages: ["@iam/db", "@iam/documents", "hono"],
      forbiddenScopes: ["@hono"],
    },
  ],
  [
    "@iam/session-kernel",
    {
      ruleId: "session-runtime-owner",
      forbiddenPackages: ["@iam/subject-access", "@iam/client-snapshot", "@iam/custom-sso", "@iam/oidc"],
    },
  ],
  ["@iam/custom-sso", { ruleId: "session-runtime-owner", forbiddenPackages: ["@iam/oidc", "@iam/db", "hono"] }],
]);

const browserContracts = new Map<string, ReadonlySet<string>>([
  ["@iam/admin", new Set(["@iam/contracts-core", "@iam/contracts-directory"])],
  ["@iam/sso", new Set(["@iam/contracts-core", "@iam/contracts-auth"])],
]);

const publicApiRuleId = "public-api-dependency-boundary";
const oidcContinuationModules = new Set(["wechat-qr", "continuation", "errors", "state", "wire"]);
const documentProducerEntries = new Set(["@iam/documents/user/producer", "@iam/documents/organization/producer"]);
const roleAssignmentSchemaEntry = "@iam/db/schema/role-assignments";
const roleAssignmentSchemaOwners = [
  "packages/assignment-resolution/src/role-assignment",
  "apps/admin-api/src/services/role",
  "apps/ops/src/commands/initialization",
];

export function analyzeRepositoryArchitecture(repoRoot: string): readonly ArchitectureViolation[] {
  const graph = collectWorkspaceGraph(repoRoot);
  if (graph.invalidManifests.size > 0) {
    throw new Error(`Invalid workspace manifests: ${[...graph.invalidManifests].join(", ")}`);
  }
  const workspaces = [...graph.byManifestPath.values()];
  const publicApiApps = selectWorkspaces(graph, "public-api").filter(isApp);
  const layeredBackendRoots = new Set(
    selectWorkspaces(graph, "layered-backend")
      .filter(isApp)
      .map(({ directory }) => `${directory}/src`),
  );

  const violations: ArchitectureViolation[] = [];
  const report = (ruleId: string, file: string, line: number, message: string) =>
    violations.push({ ruleId, file, line, message });

  for (const workspace of workspaces.filter(hasProtectedSources)) {
    const sourceRoot = `${workspace.directory}/src`;
    const aliases = readWorkspacePathAliases(repoRoot, workspace);
    const sources = loadWorkspaceSources(repoRoot, sourceRoot);
    for (const source of sources) {
      for (const { declaration, moduleSpecifier } of source.dependencies) {
        if (moduleSpecifier !== "@iam/db" || !hasValueDependency(declaration)) continue;
        report(
          "dependency-direction",
          source.file,
          lineOf(source.sourceFile, declaration),
          `Production modules must not value-${depOp(declaration)} "${moduleSpecifier}" because the root entry exports only types.`,
        );
      }
    }
    checkUnusedWorkspaceDependencies(sources, workspace, report);
    if (workspace.iamWorkspace?.kind === "frontend") {
      checkBrowserDependencies(sources, workspace, aliases, report);
      continue;
    }
    checkWorkspaceSourceDependencies(sources, sourceRoot, workspace, aliases, report);
    checkConsumerOwnedPorts(sources, report);
    if (layeredBackendRoots.has(sourceRoot) || sourceRoot === "apps/gateway/src") {
      checkDependencyDirection(sources, sourceRoot, workspace, aliases, report);
    }
    checkCoreSubpaths(workspace, sourceRoot, sources, report);
  }
  checkProductionDependencies(graph, workspaces, publicApiApps, report);
  checkDockerBuildClosure(repoRoot, graph, report);
  checkRunnerAgnosticTestSupport(repoRoot, graph.byName.get("@iam/test-support"), report);
  checkBunAsyncAssertions(repoRoot, workspaces, report);
  checkE2ESourceUnitTests(repoRoot, report);
  checkAdminAntdMocks(repoRoot, report);
  checkAdminApiNoTrpcWrappers(repoRoot, report);
  checkIntegrationCoreTableSeeder(repoRoot, report);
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
const isProtectedPackage = ({ directory, iamWorkspace }: WorkspaceNode) =>
  directory.startsWith("packages/") && iamWorkspace?.kind !== "test-support";
const hasProtectedSources = (workspace: WorkspaceNode) =>
  workspace.iamWorkspace?.kind !== "e2e" && (isProtectedPackage(workspace) || isApp(workspace));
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
    const typeReferences: ts.TypeReferenceNode[] = [];
    const visit = (node: ts.Node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        dependencies.push({ declaration: node, moduleSpecifier: node.moduleSpecifier.text });
      }
      if (ts.isTypeReferenceNode(node)) typeReferences.push(node);
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return { file, sourceFile, dependencies, typeReferences };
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

function checkAdminApiNoTrpcWrappers(repoRoot: string, report: Report) {
  for (const file of globSync("apps/admin-api/src/routes/admin/**/*.trpc.ts", {
    cwd: repoRoot,
    exclude: ["**/node_modules", "**/dist"],
  })) {
    report(
      "admin-api-no-trpc-wrapper",
      file,
      1,
      "Admin API tRPC routers mount directly from *.adapter.ts; do not add pass-through *.trpc.ts wrappers.",
    );
  }
}

const seededCoreTables = new Set(["users", "organizations", "positions", "employments", "roles", "clients"]);
const rejectionWrappers = new Set(["captureRejection", "expectRejection"]);

function collectCoreTableImports(sourceFile: ts.SourceFile) {
  const directAliases = new Map<string, string>();
  const namespaceAliases = new Set<string>();
  const rejectionAliases = new Set<string>();
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || !stmt.importClause) continue;
    const spec = stmt.moduleSpecifier.text;
    const bindings = stmt.importClause.namedBindings;
    if (!bindings) continue;
    if (spec === "@iam/db/schema" || spec.startsWith("@iam/db/schema/")) {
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

function checkIntegrationCoreTableSeeder(repoRoot: string, report: Report) {
  const files = globSync(
    [
      "apps/admin-api/test-integration/**/*.integration.test.ts",
      "apps/integration-api/test-integration/**/*.integration.test.ts",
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
    const { directAliases, namespaceAliases, rejectionAliases } = collectCoreTableImports(sourceFile);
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
            `Use @iam/db/testing/seed helpers instead of raw .insert(${tableName}) outside captureRejection/expectRejection constraint checks.`,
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

function checkConsumerOwnedPorts(sources: readonly IndexedFile[], report: Report) {
  for (const source of sources) {
    if (!source.file.endsWith(".port.ts")) continue;
    for (const { declaration, moduleSpecifier } of source.dependencies) {
      if (
        ts.isImportDeclaration(declaration) &&
        (normalizeModule(moduleSpecifier).endsWith(".repository") ||
          moduleSpecifier.split("/").includes("repositories"))
      ) {
        report(
          "consumer-owned-port",
          source.file,
          lineOf(source.sourceFile, declaration),
          `Consumer-owned ports must not import concrete repository module "${moduleSpecifier}"; declare the required protocol locally.`,
        );
      }
    }
    for (const ref of source.typeReferences) {
      if (ref.typeName.getText(source.sourceFile) !== "Pick") continue;
      const provider = ref.typeArguments?.[0];
      if (!provider) continue;
      const name = ts.isTypeReferenceNode(provider)
        ? provider.typeName.getText(source.sourceFile)
        : provider.getText(source.sourceFile);
      if (/(?:Repository|Service)$/u.test(name)) {
        report(
          "consumer-owned-port",
          source.file,
          lineOf(source.sourceFile, ref),
          `Consumer-owned ports must not derive their interface from provider type "${name}" with Pick; declare the required members directly.`,
        );
      }
    }
  }
}

function checkDependencyDirection(
  sources: readonly IndexedFile[],
  sourceRoot: string,
  workspace: WorkspaceNode,
  aliases: readonly PathAlias[],
  report: Report,
) {
  for (const source of sources) {
    const isComposition = isAtOrBelow(source.file, `${sourceRoot}/composition`);
    const isRoute = source.file.includes("/src/routes/") || source.file.startsWith("apps/gateway/src/http/");

    for (const { declaration, moduleSpecifier } of source.dependencies) {
      const line = lineOf(source.sourceFile, declaration);
      const op = depOp(declaration);
      const valOp = `value-${op}`;
      const localTarget = isRelative(moduleSpecifier)
        ? posix.join(posix.dirname(source.file), moduleSpecifier)
        : resolveAliasTarget(workspace, moduleSpecifier, aliases);
      const localPath =
        localTarget && isAtOrBelow(localTarget, sourceRoot)
          ? normalizeModule(posix.relative(sourceRoot, localTarget))
          : undefined;

      if (source.file.includes("/src/services/") && localPath && isAtOrBelow(localPath, "use-cases")) {
        report(
          "dependency-direction",
          source.file,
          line,
          `Service modules must not ${op} application use case "${moduleSpecifier}"; use cases may depend on services, not the reverse.`,
        );
        continue;
      }
      if (isRoute && isAtOrBelow(moduleSpecifier, "@iam/unit-of-work")) {
        report(
          "dependency-direction",
          source.file,
          line,
          `Route modules must not ${op} UnitOfWork from "${moduleSpecifier}"; delegate transaction workflows to an injected use case or service facade.`,
        );
        continue;
      }
      if (isRoute && localPath?.endsWith(".repository")) {
        report(
          "dependency-direction",
          source.file,
          line,
          `Route modules must not ${op} app-local repository "${moduleSpecifier}"; depend on an injected use case or service facade.`,
        );
        continue;
      }
      if (!hasValueDependency(declaration) || !localPath) continue;

      if (localPath === "lib/infra/redis" && !isComposition && !source.file.startsWith(`${sourceRoot}/lib/infra/`)) {
        report(
          "dependency-direction",
          source.file,
          line,
          `Production modules must not ${valOp} app Redis singleton "${moduleSpecifier}"; only composition and Redis infrastructure owners may wire it.`,
        );
      } else if (
        localPath === "lib/logger" &&
        !isComposition &&
        source.file !== `${sourceRoot}/app.ts` &&
        source.file !== `${sourceRoot}/lib/logger.ts` &&
        !isAtOrBelow(source.file, `${sourceRoot}/lib/logger`)
      ) {
        report(
          "dependency-direction",
          source.file,
          line,
          `Production modules must not ${valOp} app logger singleton "${moduleSpecifier}"; only composition, app assembly, and infrastructure owners may wire it.`,
        );
      } else if (/^(?:routes|services)\/.+\.(?:repository|service)$/u.test(localPath) && !isComposition) {
        report(
          "dependency-direction",
          source.file,
          line,
          `Production modules must not ${valOp} concrete provider "${moduleSpecifier}"; only composition owners may wire concrete providers.`,
        );
      }
    }
  }
}

function checkCoreSubpaths(
  workspace: WorkspaceNode,
  sourceRoot: string,
  sources: readonly IndexedFile[],
  report: Report,
) {
  for (const source of sources) {
    const isOidcContinuation =
      workspace.name === "@iam/oidc" && oidcContinuationModules.has(stripExt(source.file.slice(sourceRoot.length + 1)));
    const canReadRoleAssignments = roleAssignmentSchemaOwners.some((dir) => isAtOrBelow(source.file, dir));

    for (const { declaration, moduleSpecifier } of source.dependencies) {
      const line = lineOf(source.sourceFile, declaration);
      if (
        workspace.name === "@iam/auth-api" &&
        isAtOrBelow(moduleSpecifier, "@iam/oidc") &&
        moduleSpecifier !== "@iam/oidc/wechat-qr"
      ) {
        report(
          publicApiRuleId,
          source.file,
          line,
          `Auth API may consume OIDC only through @iam/oidc/wechat-qr, received "${moduleSpecifier}".`,
        );
      } else if (isOidcContinuation && isRelative(moduleSpecifier)) {
        const target = posix.join(posix.dirname(source.file), moduleSpecifier);
        if (
          isAtOrBelow(target, sourceRoot) &&
          !oidcContinuationModules.has(stripExt(target.slice(sourceRoot.length + 1)))
        ) {
          report(
            publicApiRuleId,
            source.file,
            line,
            `The OIDC continuation surface must remain independent of the full OIDC runtime, received "${moduleSpecifier}".`,
          );
        }
      } else if (workspace.name === "@iam/sso-api" && documentProducerEntries.has(moduleSpecifier)) {
        report(publicApiRuleId, source.file, line, `SSO API must not depend on queue producers "${moduleSpecifier}".`);
      } else if (!canReadRoleAssignments && moduleSpecifier === roleAssignmentSchemaEntry) {
        report(
          "role-resolution-owner",
          source.file,
          line,
          `Only Role Assignment Resolver, Admin Role Management and formal initialization source owners may ${depOp(declaration)} dedicated Role Assignment schema entry "${moduleSpecifier}".`,
        );
      }
    }
  }
}

function checkProductionDependencies(
  graph: WorkspaceGraph,
  workspaces: readonly WorkspaceNode[],
  publicApiApps: readonly WorkspaceNode[],
  report: Report,
) {
  for (const workspace of workspaces) {
    const ownerRule = workspace.name ? workspaceDependencyMatrix.get(workspace.name) : undefined;
    const isNonHttp =
      (workspace.directory.startsWith("packages/") && workspace.name !== "@iam/api-core") ||
      workspace.name === "@iam/worker" ||
      workspace.name === "@iam/ops";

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
      if (isNonHttp && dep === "@iam/api-core") fail("http-owner");
      if (dep === "@trpc/server" && workspace.name !== "@iam/admin-api") fail("trpc-server-owner");
      const contracts = browserContracts.get(workspace.name ?? "");
      if (contracts && dep.startsWith("@iam/") && !contracts.has(dep)) fail("browser-dependency-boundary");
      if (ownerRule && !ownerRule.allowedPackages?.includes(dep)) {
        const forbidden =
          ownerRule.forbiddenPackages?.includes(dep) ||
          ownerRule.forbiddenScopes?.some((scope) => dep.startsWith(`${scope}/`));
        if (forbidden) fail(ownerRule.ruleId);
      }
    }
  }

  for (const app of publicApiApps) {
    const forbidden = new Set(app.name ? publicApiForbiddenPackages.get(app.name) : undefined);
    if (forbidden.size === 0) continue;
    const visited = new Set([app]);
    const pending = [{ workspace: app, path: [app.name ?? app.directory] }];
    const reported = new Set<string>();
    for (const { workspace, path } of pending) {
      for (const dep of workspace.productionDependencies) {
        if (forbidden.has(dep)) {
          if (reported.has(dep)) continue;
          reported.add(dep);
          report(
            publicApiRuleId,
            workspace.manifestPath,
            dependencyLine(workspace.manifestText, dep),
            `Forbidden production dependency: ${[...path, dep].join(" -> ")}.`,
          );
          continue;
        }
        const target = graph.byName.get(dep);
        if (target && !visited.has(target)) {
          visited.add(target);
          pending.push({ workspace: target, path: [...path, dep] });
        }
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
  if (ts.isExportDeclaration(declaration)) {
    if (declaration.isTypeOnly) return false;
    if (!declaration.exportClause || !ts.isNamedExports(declaration.exportClause)) return true;
    const { elements } = declaration.exportClause;
    return elements.length === 0 || elements.some((el) => !el.isTypeOnly);
  }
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
const stripExt = (path: string) => path.replace(/\.[jt]sx?$|\.mts$/u, "");
const normalizeModule = (path: string) => stripExt(path).replace(/\/index$/u, "");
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
