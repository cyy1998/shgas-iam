import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, posix, relative, resolve, sep } from "node:path";
import process from "node:process";
import ts from "typescript";
import {
  collectWorkspaceGraph,
  expandWorkspaceClosure,
  resolveWorkspaceDependency,
  selectWorkspaces,
  type WorkspaceDependency,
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
type PathAlias = Readonly<{ prefix: string; suffix: string; targetPrefix: string; targetSuffix: string }>;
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
const loginIntegrationPackages = ["bcrypt", "bcrypt-ts", "@cap.js/server", "pngjs"];
const serviceForbiddenPackages = new Map<string, readonly string[]>([
  ["@iam/auth-api", ["@iam/delegation"]],
  ["@iam/sso-api", ["@iam/sms", "@iam/delegation", "@iam/jobs", "bullmq", ...loginIntegrationPackages]],
  ["@iam/integration-api", ["@iam/oidc", "@iam/custom-sso", ...loginIntegrationPackages]],
]);

const workspaceDependencyMatrix = new Map<string, WorkspaceRule>([
  [
    "@iam/runtime",
    {
      ruleId: "runtime-owner",
      forbiddenPackages: ["hono", "hono-pino", "@scalar/hono-api-reference"],
      forbiddenScopes: ["@iam", "@hono", "@trpc"],
      allowedPackages: ["@iam/contracts", "@iam/runtime"],
    },
  ],
  [
    "@iam/client-snapshot",
    { ruleId: "client-snapshot-owner", forbiddenPackages: ["@iam/db", "hono"], forbiddenScopes: ["@hono"] },
  ],
  ["@iam/login-restriction", { ruleId: "login-restriction-ownership" }],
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
  [
    "@iam/client-subject-projection",
    {
      ruleId: "client-subject-projection-owner",
      forbiddenPackages: [
        "@iam/runtime",
        "@iam/client-snapshot",
        "@iam/session-kernel",
        "@iam/subject-access",
        "@iam/db",
        "@iam/domain",
        "@iam/documents",
        "@iam/custom-sso",
        "hono",
        "ioredis",
      ],
      forbiddenScopes: ["@hono"],
    },
  ],
  ["@iam/custom-sso", { ruleId: "session-runtime-owner", forbiddenPackages: ["@iam/oidc", "@iam/db", "hono"] }],
  ["@iam/worker", { ruleId: "worker-ownership" }],
  ["@iam/ops", { ruleId: "ops-ownership" }],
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
  const publicApiApps = selectWorkspaces(graph, { tier: "public-api" }).filter(isApp);
  const layeredBackendRoots = selectWorkspaces(graph, { tier: "layered-backend" })
    .filter(isApp)
    .map(({ directory }) => `${directory}/src`);

  const violations: ArchitectureViolation[] = [];
  const report = (ruleId: string, file: string, line: number, message: string) =>
    violations.push({ ruleId, file, line, message });

  for (const workspace of workspaces.filter(hasProtectedSources)) {
    const sourceRoot = `${workspace.directory}/src`;
    const aliases = readWorkspacePathAliases(repoRoot, workspace);
    const sources = loadWorkspaceSources(repoRoot, sourceRoot);
    checkWorkspaceSourceDependencies(sources, sourceRoot, workspace, aliases, report);
    checkConsumerOwnedPorts(sources, report);
    checkDependencyDirection(sources, sourceRoot, layeredBackendRoots, aliases, report);
    checkCoreSubpaths(workspace, sourceRoot, sources, report);
  }
  checkProductionDependencyMatrix(graph, workspaces, report);
  checkPublicApiProductionClosure(graph, publicApiApps, report);
  checkDockerBuildClosure(repoRoot, graph, report);

  return violations.sort(compareViolations);
}

const isApp = ({ directory }: WorkspaceNode) => directory.startsWith("apps/");
const isProtectedPackage = ({ directory, iamWorkspace }: WorkspaceNode) =>
  directory.startsWith("packages/") && iamWorkspace?.kind !== "test-support";
const hasProtectedSources = (workspace: WorkspaceNode) =>
  workspace.iamWorkspace?.kind !== "e2e" &&
  (isProtectedPackage(workspace) || (isApp(workspace) && workspace.iamWorkspace?.kind !== "frontend"));

function readWorkspacePathAliases(repoRoot: string, workspace: WorkspaceNode): PathAlias[] {
  const configPath = join(repoRoot, workspace.directory, "tsconfig.json");
  if (!existsSync(configPath)) return [];
  const parsed = ts.parseConfigFileTextToJson(configPath, readFileSync(configPath, "utf8")).config;
  const paths = parsed?.compilerOptions?.paths as Record<string, unknown> | undefined;
  if (!paths || typeof paths !== "object") return [];
  const aliases: PathAlias[] = [];
  for (const [pattern, targets] of Object.entries(paths)) {
    const target = Array.isArray(targets) && typeof targets[0] === "string" ? targets[0] : undefined;
    if (!target) continue;
    const star = pattern.indexOf("*");
    const targetStar = target.indexOf("*");
    const prefix = star === -1 ? pattern : pattern.slice(0, star);
    const suffix = star === -1 ? "" : pattern.slice(star + 1);
    const targetPrefix = targetStar === -1 ? target : target.slice(0, targetStar);
    const targetSuffix = targetStar === -1 ? "" : target.slice(targetStar + 1);
    aliases.push({ prefix, suffix, targetPrefix, targetSuffix });
  }
  return aliases;
}

function resolveAliasTarget(workspace: WorkspaceNode, specifier: string, aliases: readonly PathAlias[]) {
  for (const { prefix, suffix, targetPrefix, targetSuffix } of aliases) {
    if (
      specifier.length >= prefix.length + suffix.length &&
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix)
    ) {
      const wildcard = specifier.slice(prefix.length, specifier.length - suffix.length);
      return posix.join(workspace.directory, `${targetPrefix}${wildcard}${targetSuffix}`);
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

function checkWorkspaceSourceDependencies(
  sources: readonly IndexedFile[],
  sourceRoot: string,
  workspace: WorkspaceNode,
  aliases: readonly PathAlias[],
  report: Report,
) {
  const prodDeps = new Set(workspace.productionDependencies.map(({ name }) => name));
  for (const source of sources) {
    const isTestHelper = /(?:testing|-fixture)\.ts$/u.test(source.file);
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
      if (isTestHelper || isBuiltin(moduleSpecifier) || moduleSpecifier === "bun") continue;
      const pkg = modulePackageName(moduleSpecifier);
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
  layeredBackendRoots: readonly string[],
  aliases: readonly PathAlias[],
  report: Report,
) {
  const isLayered = layeredBackendRoots.includes(sourceRoot);
  if (!isLayered && sourceRoot !== "apps/gateway/src") return;
  const workspace = { directory: posix.dirname(sourceRoot) } as WorkspaceNode;

  for (const source of sources) {
    const isComposition = isAtOrBelow(source.file, `${sourceRoot}/composition`);
    const isRepo = source.file.startsWith(`${sourceRoot}/services/`) && source.file.endsWith(".repository.ts");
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

      if (moduleSpecifier === "@iam/db" && hasValueDependency(declaration) && !isComposition && !isRepo) {
        report(
          "dependency-direction",
          source.file,
          line,
          `Production modules must not ${valOp} database singleton "${moduleSpecifier}"; only composition and repository implementations own database wiring.`,
        );
        continue;
      }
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

function checkProductionDependencyMatrix(graph: WorkspaceGraph, workspaces: readonly WorkspaceNode[], report: Report) {
  for (const workspace of workspaces) {
    const ownerRule = workspace.name ? workspaceDependencyMatrix.get(workspace.name) : undefined;
    const isNonHttp =
      (workspace.directory.startsWith("packages/") && workspace.name !== "@iam/api-core") ||
      workspace.name === "@iam/worker" ||
      workspace.name === "@iam/ops";

    for (const dependency of workspace.productionDependencies) {
      const target = resolveWorkspaceDependency(graph, workspace, dependency);
      const names = [dependency.name, target.name ?? dependency.name];
      const ruleIds: string[] = [];
      if (names.includes("@iam/test-support") || target.workspace?.iamWorkspace?.kind === "test-support") {
        ruleIds.push("test-support-ownership");
      }
      if (isNonHttp && names.includes("@iam/api-core")) ruleIds.push("http-owner");
      if (ownerRule) {
        const forbiddenWs =
          target.workspace &&
          target.workspace !== workspace &&
          (isApp(target.workspace) ||
            (ownerRule.allowedPackages && !ownerRule.allowedPackages.includes(target.name ?? "")));
        const forbiddenPkg = names.some(
          (name) =>
            !ownerRule.allowedPackages?.includes(name) &&
            (ownerRule.forbiddenPackages?.includes(name) ||
              ownerRule.forbiddenScopes?.some((scope) => name.startsWith(`${scope}/`))),
        );
        if (forbiddenWs || forbiddenPkg) ruleIds.push(ownerRule.ruleId);
      }
      if (ruleIds.length === 0) continue;
      const line = dependencyDeclarationLine(workspace, dependency);
      for (const ruleId of ruleIds) {
        report(
          ruleId,
          workspace.manifestPath,
          line,
          `Forbidden production dependency: ${workspace.name ?? workspace.directory} -> ${dependency.name}.`,
        );
      }
    }
  }
}

function checkPublicApiProductionClosure(
  graph: WorkspaceGraph,
  publicApiApps: readonly WorkspaceNode[],
  report: Report,
) {
  for (const app of publicApiApps) {
    const peers = new Set(publicApiApps.filter((peer) => peer !== app));
    const forbidden = new Set(app.name ? serviceForbiddenPackages.get(app.name) : undefined);
    for (const peer of peers) if (peer.name) forbidden.add(peer.name);

    const visited = new Set([app]);
    const pending = [{ workspace: app, path: [app.name ?? app.directory] }];
    const reported = new Set<string>();
    for (const { workspace, path } of pending) {
      for (const dependency of workspace.productionDependencies) {
        const target = resolveWorkspaceDependency(graph, workspace, dependency);
        const hit = [dependency.name, target.name].find((name) => name && forbidden.has(name));
        if (hit || (target.workspace && peers.has(target.workspace))) {
          const label = hit ?? target.workspace?.directory ?? dependency.name;
          if (reported.has(label)) continue;
          reported.add(label);
          report(
            publicApiRuleId,
            workspace.manifestPath,
            dependencyDeclarationLine(workspace, dependency),
            `Forbidden production dependency: ${[...path, label].join(" -> ")}.`,
          );
        } else if (target.workspace && !visited.has(target.workspace)) {
          visited.add(target.workspace);
          pending.push({ workspace: target.workspace, path: [...path, target.name ?? target.workspace.directory] });
        }
      }
    }
  }
}

function checkDockerBuildClosure(repoRoot: string, graph: WorkspaceGraph, report: Report) {
  const protectedManifests = new Set(
    [...graph.byManifestPath.values()].filter(isProtectedPackage).map(({ manifestPath }) => manifestPath),
  );
  for (const app of [...graph.byManifestPath.values()].filter(isApp)) {
    const file = `${app.directory}/Dockerfile`;
    const dockerFile = join(repoRoot, file);
    if (!existsSync(dockerFile)) continue;

    const copySources = new Set(
      readFileSync(dockerFile, "utf8")
        .split(/\r?\n/u)
        .flatMap((line) => {
          const source = /^\s*COPY\s+(\S+)\s+\S+\s*$/u.exec(line)?.[1]?.replace(/^\.\//u, "");
          return source ? [source] : [];
        }),
    );
    const copiedManifests = [...copySources].filter((src) => graph.byManifestPath.has(src));
    const closure = expandWorkspaceClosure(graph, [app.manifestPath, ...copiedManifests]);
    const imageName = app.name ?? `@iam/${posix.basename(app.directory)}`;

    for (const manifestPath of closure) {
      const workspace = graph.byManifestPath.get(manifestPath);
      if (!workspace) continue;
      const wsName = workspace.name ?? workspace.directory;
      const isImageApp = manifestPath === app.manifestPath;

      if (isImageApp || protectedManifests.has(manifestPath)) {
        const dirSrc = `${workspace.directory}/`;
        const required = [manifestPath, ...(!isImageApp || !copySources.has(`${dirSrc}src/`) ? [dirSrc] : [])];
        for (const src of required) {
          if (!copySources.has(src)) {
            report(
              "docker-build-closure",
              file,
              1,
              `Docker image ${imageName} consumes ${wsName} but does not COPY "${src}" from the workspace.`,
            );
          }
        }
      } else if (
        !copySources.has(manifestPath) &&
        [...expandWorkspaceClosure(graph, [manifestPath])].some((dep) => protectedManifests.has(dep))
      ) {
        report(
          "docker-build-closure",
          file,
          1,
          `Docker image ${imageName} reaches protected architecture workspaces through ${wsName} but does not COPY "${manifestPath}" from the workspace.`,
        );
      }
    }
  }
}

function dependencyDeclarationLine(workspace: WorkspaceNode, dependency: WorkspaceDependency) {
  const source = ts.parseJsonText(workspace.manifestPath, workspace.manifestText);
  const findProp = (expr: ts.Expression | undefined, name: string) =>
    expr && ts.isObjectLiteralExpression(expr)
      ? expr.properties.findLast(
          (p): p is ts.PropertyAssignment =>
            ts.isPropertyAssignment(p) && ts.isStringLiteral(p.name) && p.name.text === name,
        )
      : undefined;
  const [stmt] = source.statements;
  const section = stmt && ts.isExpressionStatement(stmt) ? findProp(stmt.expression, dependency.section) : undefined;
  const decl = findProp(section?.initializer, dependency.name);
  if (decl) return lineOf(source, decl);
  throw new Error(`Could not locate ${dependency.section}.${dependency.name} in ${workspace.manifestPath}`);
}

function hasValueDependency(declaration: DependencyDecl) {
  if (ts.isExportDeclaration(declaration)) {
    if (declaration.isTypeOnly) return false;
    if (!declaration.exportClause || !ts.isNamedExports(declaration.exportClause)) return true;
    return declaration.exportClause.elements.some((el) => !el.isTypeOnly);
  }
  const clause = declaration.importClause;
  if (!clause) return true;
  if (clause.isTypeOnly) return false;
  if (clause.name || (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings))) return true;
  return Boolean(clause.namedBindings?.elements.some((el) => !el.isTypeOnly));
}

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
