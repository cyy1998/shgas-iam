import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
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

type IndexedSourceFile = Readonly<{
  file: string;
  sourceFile: ts.SourceFile;
  dependencies: readonly StaticDependency[];
  typeReferences: readonly ts.TypeReferenceNode[];
}>;

type StaticDependencyDeclaration =
  | ts.ImportDeclaration
  | ts.ExportDeclaration
  | ts.ImportEqualsDeclaration
  | ts.ImportTypeNode
  | ts.CallExpression;

type StaticDependency = Readonly<{
  declaration: StaticDependencyDeclaration;
  moduleSpecifier: string;
  aliasTarget?: string;
}>;

const excludedSourceDirectories = new Set([
  "__generated__",
  "__tests__",
  ".turbo",
  "build",
  "coverage",
  "dist",
  "generated",
  "node_modules",
  "out",
  "test",
  "testing",
  "tests",
]);

const loginIntegrationPackages = ["bcrypt", "bcrypt-ts", "@cap.js/server", "pngjs"];
const serviceForbiddenPackages = new Map<string, readonly string[]>([
  ["@iam/auth-api", ["@iam/delegation"]],
  ["@iam/sso-api", ["@iam/sms", "@iam/delegation", "@iam/jobs", "bullmq", ...loginIntegrationPackages]],
  ["@iam/integration-api", ["@iam/oidc", "@iam/custom-sso", ...loginIntegrationPackages]],
]);

type WorkspaceDependencyRule = Readonly<{
  ruleId: string;
  forbiddenPackages?: readonly string[];
  forbiddenScopes?: readonly string[];
  allowedPackages?: readonly string[];
}>;

// These owners depend on shared capabilities, never another application workspace.
const workspaceDependencyMatrix = new Map<string, WorkspaceDependencyRule>([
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

type PublicApiBoundary = {
  app: WorkspaceNode;
  peers: ReadonlySet<WorkspaceNode>;
  forbiddenPackages: ReadonlySet<string>;
};

const publicApiDependencyRuleId = "public-api-dependency-boundary";
const oidcPackage = "@iam/oidc";
const oidcContinuationEntry = `${oidcPackage}/wechat-qr`;
const oidcContinuationModules = new Set(["wechat-qr", "continuation", "errors", "state", "wire"]);
const documentProducerEntries = new Set(["@iam/documents/user/producer", "@iam/documents/organization/producer"]);
const roleAssignmentSchemaEntry = "@iam/db/schema/role-assignments";
const roleAssignmentSchemaOwners = [
  "packages/assignment-resolution/src/role-assignment/internal",
  "apps/admin-api/src/services/role",
  "apps/ops/src/commands/initialization",
];

export function analyzeRepositoryArchitecture(repoRoot: string): readonly ArchitectureViolation[] {
  repoRoot = realpathSync(repoRoot);
  const graph = collectWorkspaceGraph(repoRoot);
  if (graph.invalidManifests.size > 0) {
    throw new Error(`Invalid workspace manifests: ${[...graph.invalidManifests].join(", ")}`);
  }
  const workspaces = [...graph.byManifestPath.values()];
  const publicApiApps = selectWorkspaces(graph, { tier: "public-api" }).filter(isApplicationWorkspace);
  const publicApiBoundaries = publicApiApps.map((app): PublicApiBoundary => {
    const peers = new Set(publicApiApps.filter((peer) => peer !== app));
    const forbiddenPackages = new Set(app.name ? serviceForbiddenPackages.get(app.name) : undefined);
    for (const peer of peers) {
      if (peer.name) forbiddenPackages.add(peer.name);
    }
    return { app, peers, forbiddenPackages };
  });
  const layeredBackendSourceRoots = selectWorkspaces(graph, { tier: "layered-backend" })
    .filter(isApplicationWorkspace)
    .map(({ directory }) => `${directory}/src`);
  const sourceViolations = workspaces.filter(hasProtectedSources).flatMap((workspace) => {
    const sourceRoot = `${workspace.directory}/src`;
    const sources = loadWorkspaceSources(repoRoot, sourceRoot, readApplicationAliasResolver(repoRoot, workspace));
    return [
      ...collectWorkspaceSourceDependencyViolations(sources, sourceRoot, workspace),
      ...collectConsumerOwnedPortViolations(sources),
      ...collectDependencyDirectionViolations(sources, layeredBackendSourceRoots),
      ...collectCoreSubpathViolations(graph, workspace, sourceRoot, sources),
    ];
  });
  return [
    ...sourceViolations,
    ...collectProductionDependencyViolations(graph, workspaces),
    ...collectPublicApiProductionDependencyViolations(graph, publicApiBoundaries),
    ...collectDockerBuildClosureViolations(repoRoot, graph),
  ].sort(compareViolations);
}

function isApplicationWorkspace({ directory }: WorkspaceNode) {
  return directory.startsWith("apps/");
}

function isProtectedSharedPackage({ directory, iamWorkspace }: WorkspaceNode) {
  return directory.startsWith("packages/") && iamWorkspace?.kind !== "test-support";
}

function hasProtectedSources(workspace: WorkspaceNode) {
  const kind = workspace.iamWorkspace?.kind;
  return (
    kind !== "e2e" &&
    (isProtectedSharedPackage(workspace) || (isApplicationWorkspace(workspace) && kind !== "frontend"))
  );
}

type ResolveApplicationAlias = (specifier: string, from: string) => string | undefined;

function loadWorkspaceSources(
  repoRoot: string,
  sourceRoot: string,
  resolveAlias: ResolveApplicationAlias | undefined,
): readonly IndexedSourceFile[] {
  const sourceFiles = collectSourceFiles(join(repoRoot, sourceRoot));
  return sourceFiles.map((absoluteFile) => {
    const file = toPosixPath(relative(repoRoot, absoluteFile));
    const content = readFileSync(absoluteFile, "utf8");
    const sourceFile = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
    return indexSourceFile(file, sourceFile, (specifier) => resolveAlias?.(specifier, absoluteFile));
  });
}

function collectSourceFiles(root: string): string[] {
  if (!existsSync(root)) return [];

  const files: string[] = [];
  visit(root);
  return files;

  function visit(directory: string) {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      compareText(left.name, right.name),
    );

    for (const entry of entries) {
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!excludedSourceDirectories.has(entry.name)) visit(absolutePath);
        continue;
      }
      if (entry.isFile() && isSourceFile(entry.name)) files.push(absolutePath);
    }
  }
}

function isSourceFile(file: string) {
  return /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file) && !/\.(?:spec|test)\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file);
}

function indexSourceFile(
  file: string,
  sourceFile: ts.SourceFile,
  resolveAlias: (specifier: string) => string | undefined,
): IndexedSourceFile {
  const dependencies: StaticDependency[] = [];
  const typeReferences: ts.TypeReferenceNode[] = [];

  visit(sourceFile);
  return {
    file,
    sourceFile,
    dependencies,
    typeReferences,
  };

  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      addDependency(node, node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      addDependency(node, node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      addDependency(node, node.argument.literal);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) {
        addDependency(node, node.arguments[0]);
      }
    }
    if (ts.isTypeReferenceNode(node)) typeReferences.push(node);
    ts.forEachChild(node, visit);
  }

  function addDependency(declaration: StaticDependencyDeclaration, specifier: ts.Expression | undefined) {
    if (specifier && ts.isStringLiteralLike(specifier)) {
      dependencies.push({ declaration, moduleSpecifier: specifier.text, aliasTarget: resolveAlias(specifier.text) });
    }
  }
}

function collectWorkspaceSourceDependencyViolations(
  sources: readonly IndexedSourceFile[],
  sourceRoot: string,
  workspace: WorkspaceNode,
) {
  const productionDependencies = new Set(workspace.productionDependencies.map(({ name }) => name));
  return sources.flatMap((source) => {
    const isTestHelper = /(?:testing|-fixture)\.ts$/u.test(source.file);
    return source.dependencies.flatMap(({ declaration, moduleSpecifier, aliasTarget }): ArchitectureViolation[] => {
      const location = { file: source.file, line: lineOf(source.sourceFile, declaration) };
      if (aliasTarget !== undefined) {
        if (isPathAtOrBelow(aliasTarget, workspace.directory)) return [];
        return [
          {
            ruleId: "workspace-relative-import",
            ...location,
            message: `Path alias "${moduleSpecifier}" resolves to "${aliasTarget}" outside workspace "${workspace.directory}".`,
          },
        ];
      }
      if (isRelativeModule(moduleSpecifier)) {
        const target = posix.join(posix.dirname(source.file), moduleSpecifier);
        if (isPathAtOrBelow(target, sourceRoot)) return [];
        return [
          {
            ruleId: "workspace-relative-import",
            ...location,
            message: `Relative dependency "${moduleSpecifier}" leaves the workspace source root "${sourceRoot}".`,
          },
        ];
      }
      if (isTestHelper || isBuiltin(moduleSpecifier)) return [];
      const packageName = modulePackageName(moduleSpecifier);
      if (packageName === workspace.name || productionDependencies.has(packageName)) return [];
      return [
        {
          ruleId: "undeclared-production-dependency",
          ...location,
          message: `Declare "${packageName}" as a production dependency in "${workspace.manifestPath}" to use "${moduleSpecifier}".`,
        },
      ];
    });
  });
}

function isRelativeModule(moduleSpecifier: string) {
  return /^\.{1,2}(?:\/|$)/u.test(moduleSpecifier);
}

function modulePackageName(moduleSpecifier: string) {
  return moduleSpecifier.split("/", moduleSpecifier.startsWith("@") ? 2 : 1).join("/");
}

function readApplicationAliasResolver(repoRoot: string, workspace: WorkspaceNode): ResolveApplicationAlias | undefined {
  if (!isApplicationWorkspace(workspace)) return undefined;
  const configPath = resolve(repoRoot, workspace.directory, "tsconfig.json");
  if (!existsSync(configPath)) return undefined;
  const config = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      // Source files are discovered separately.
      readDirectory: () => [],
      onUnRecoverableConfigFileDiagnostic: () => {},
    },
  );
  const aliases = Object.keys(config?.options.paths ?? {});
  if (!config || aliases.length === 0) return undefined;
  const cache = ts.createModuleResolutionCache(dirname(configPath), (path) => path, config.options);
  return (specifier, from) => {
    if (!aliases.some((alias) => matchesPathAlias(specifier, alias))) return undefined;
    let target: string | undefined;
    try {
      target = Bun.resolveSync(specifier, dirname(from));
    } catch {
      // Declaration-only aliases may resolve in TypeScript alone.
      target = ts.resolveModuleName(specifier, from, config.options, ts.sys, cache).resolvedModule?.resolvedFileName;
    }
    if (target && existsSync(target)) return toPosixPath(relative(repoRoot, realpathSync(target)));
  };
}

function matchesPathAlias(moduleSpecifier: string, alias: string) {
  const wildcard = alias.indexOf("*");
  if (wildcard === -1) return moduleSpecifier === alias;
  const prefix = alias.slice(0, wildcard);
  const suffix = alias.slice(wildcard + 1);
  return (
    moduleSpecifier.length >= prefix.length + suffix.length &&
    moduleSpecifier.startsWith(prefix) &&
    moduleSpecifier.endsWith(suffix)
  );
}

function collectConsumerOwnedPortViolations(sources: readonly IndexedSourceFile[]): ArchitectureViolation[] {
  return sources
    .filter((source) => source.file.endsWith(".port.ts"))
    .flatMap((source) => {
      const importViolations = source.dependencies.flatMap(
        ({ declaration, moduleSpecifier }): ArchitectureViolation[] => {
          if (!ts.isImportDeclaration(declaration) || !isConcreteRepositoryModule(moduleSpecifier)) return [];
          return [
            {
              ruleId: "consumer-owned-port",
              file: source.file,
              line: lineOf(source.sourceFile, declaration),
              message:
                `Consumer-owned ports must not import concrete repository module "${moduleSpecifier}"; ` +
                "declare the required protocol locally.",
            },
          ];
        },
      );
      const pickViolations = source.typeReferences.flatMap((reference): ArchitectureViolation[] => {
        if (reference.typeName.getText(source.sourceFile) !== "Pick") return [];
        const providerType = reference.typeArguments?.[0];
        if (!providerType) return [];
        const providerTypeName = referencedTypeName(providerType, source.sourceFile);
        if (!/(?:Repository|Service)$/u.test(providerTypeName)) return [];
        return [
          {
            ruleId: "consumer-owned-port",
            file: source.file,
            line: lineOf(source.sourceFile, reference),
            message:
              `Consumer-owned ports must not derive their interface from provider type "${providerTypeName}" with Pick; ` +
              "declare the required members directly.",
          },
        ];
      });

      return [...importViolations, ...pickViolations];
    });
}

function collectDependencyDirectionViolations(
  sources: readonly IndexedSourceFile[],
  layeredBackendSourceRoots: readonly string[],
): ArchitectureViolation[] {
  return sources.flatMap((source) => {
    const sourceRoot = layeredBackendSourceRoots.find((root) => isPathAtOrBelow(source.file, root));
    if (!sourceRoot && !isPathAtOrBelow(source.file, "apps/gateway/src")) return [];
    return collectSourceDependencyDirectionViolations(source, sourceRoot, layeredBackendSourceRoots);
  });
}

function collectCoreSubpathViolations(
  graph: WorkspaceGraph,
  workspace: WorkspaceNode,
  sourceRoot: string,
  sources: readonly IndexedSourceFile[],
) {
  const oidcDirectory = graph.byName.get(oidcPackage)?.directory;
  const continuationTarget = workspaceExportTarget(graph, oidcContinuationEntry);
  const producerTargets = new Set([...documentProducerEntries].map((entry) => workspaceExportTarget(graph, entry)));
  const roleAssignmentTarget = workspaceExportTarget(graph, roleAssignmentSchemaEntry);
  const productionAliases = new Map<string, string>();
  for (const dependency of workspace.productionDependencies) {
    const { name } = resolveWorkspaceDependency(graph, workspace, dependency);
    if (name && name !== dependency.name) productionAliases.set(dependency.name, name);
  }

  return sources.flatMap((source) => {
    const isOidcContinuation =
      workspace.name === oidcPackage &&
      oidcContinuationModules.has(stripSourceExtension(source.file.slice(sourceRoot.length + 1)));
    const canAccessRoleAssignments = roleAssignmentSchemaOwners.some((directory) =>
      isPathAtOrBelow(source.file, directory),
    );

    return source.dependencies.flatMap(({ declaration, moduleSpecifier, aliasTarget }): ArchitectureViolation[] => {
      const packageName = modulePackageName(moduleSpecifier);
      const packageAliasTarget = productionAliases.get(packageName);
      const entry = packageAliasTarget
        ? packageAliasTarget + moduleSpecifier.slice(packageName.length)
        : moduleSpecifier;
      const location = { file: source.file, line: lineOf(source.sourceFile, declaration) };

      if (
        workspace.name === "@iam/auth-api" &&
        (aliasTarget === undefined
          ? isPathAtOrBelow(entry, oidcPackage) && entry !== oidcContinuationEntry
          : oidcDirectory !== undefined &&
            isPathAtOrBelow(aliasTarget, oidcDirectory) &&
            aliasTarget !== continuationTarget)
      ) {
        return [
          {
            ruleId: publicApiDependencyRuleId,
            ...location,
            message: `Auth API may consume OIDC only through ${oidcContinuationEntry}, received "${moduleSpecifier}".`,
          },
        ];
      }
      if (isOidcContinuation) {
        const target = isRelativeModule(entry)
          ? posix.join(posix.dirname(source.file), entry)
          : isPathAtOrBelow(entry, oidcPackage)
            ? sourceRoot + entry.slice(oidcPackage.length)
            : undefined;
        if (
          target !== undefined &&
          isPathAtOrBelow(target, sourceRoot) &&
          !oidcContinuationModules.has(stripSourceExtension(target.slice(sourceRoot.length + 1)))
        ) {
          return [
            {
              ruleId: publicApiDependencyRuleId,
              ...location,
              message: `The OIDC continuation surface must remain independent of the full OIDC runtime, received "${moduleSpecifier}".`,
            },
          ];
        }
      }
      if (
        workspace.name === "@iam/sso-api" &&
        (aliasTarget === undefined ? documentProducerEntries.has(entry) : producerTargets.has(aliasTarget))
      ) {
        return [
          {
            ruleId: publicApiDependencyRuleId,
            ...location,
            message: `SSO API must not depend on queue producers "${moduleSpecifier}".`,
          },
        ];
      }
      if (
        !canAccessRoleAssignments &&
        (aliasTarget === undefined ? entry === roleAssignmentSchemaEntry : aliasTarget === roleAssignmentTarget)
      ) {
        return [
          {
            ruleId: "role-resolution-owner",
            ...location,
            message:
              "Only Role Assignment Resolver, Admin Role Management and formal initialization source owners " +
              `may ${dependencyOperation(declaration)} dedicated Role Assignment schema entry "${moduleSpecifier}".`,
          },
        ];
      }
      return [];
    });
  });
}

function workspaceExportTarget(graph: WorkspaceGraph, entry: string) {
  const packageName = modulePackageName(entry);
  const workspace = graph.byName.get(packageName);
  const exports = workspace?.manifest.exports;
  if (!workspace || !exports || typeof exports !== "object" || Array.isArray(exports)) return undefined;
  const target = (exports as Record<string, unknown>)[`.${entry.slice(packageName.length)}`];
  if (typeof target === "string") return posix.join(workspace.directory, target);
}

function collectSourceDependencyDirectionViolations(
  source: IndexedSourceFile,
  sourceRoot: string | undefined,
  layeredBackendSourceRoots: readonly string[],
): ArchitectureViolation[] {
  const isCompositionOwner = sourceRoot && isPathAtOrBelow(source.file, `${sourceRoot}/composition`);
  const isRepositoryImplementation =
    sourceRoot && source.file.startsWith(`${sourceRoot}/services/`) && source.file.endsWith(".repository.ts");
  return source.dependencies.flatMap(({ declaration, moduleSpecifier }): ArchitectureViolation[] => {
    const normalizedSpecifier = normalizeStaticModulePath(moduleSpecifier);
    const aliasedModule = resolveAliasedAppModule(normalizedSpecifier, layeredBackendSourceRoots);
    if (
      moduleSpecifier === "@iam/db" &&
      hasValueDependency(declaration) &&
      !isCompositionOwner &&
      !isRepositoryImplementation
    ) {
      return [
        {
          ruleId: "dependency-direction",
          file: source.file,
          line: lineOf(source.sourceFile, declaration),
          message:
            `Production modules must not ${valueDependencyOperation(declaration)} ` +
            `database singleton "${moduleSpecifier}"; ` +
            "only composition and repository implementations own database wiring.",
        },
      ];
    }
    if (source.file.includes("/src/services/") && isApplicationUseCaseModule(normalizedSpecifier, aliasedModule)) {
      return [
        {
          ruleId: "dependency-direction",
          file: source.file,
          line: lineOf(source.sourceFile, declaration),
          message:
            `Service modules must not ${dependencyOperation(declaration)} ` +
            `application use case "${moduleSpecifier}"; ` +
            "use cases may depend on services, not the reverse.",
        },
      ];
    }
    if (source.file.includes("/src/routes/") || source.file.startsWith("apps/gateway/src/http/")) {
      if (isPathAtOrBelow(moduleSpecifier, "@iam/unit-of-work")) {
        return [
          {
            ruleId: "dependency-direction",
            file: source.file,
            line: lineOf(source.sourceFile, declaration),
            message:
              `Route modules must not ${dependencyOperation(declaration)} ` +
              `UnitOfWork from "${moduleSpecifier}"; ` +
              "delegate transaction workflows to an injected use case or service facade.",
          },
        ];
      }
      if (isAppLocalRepositoryModule(normalizedSpecifier, aliasedModule)) {
        return [
          {
            ruleId: "dependency-direction",
            file: source.file,
            line: lineOf(source.sourceFile, declaration),
            message:
              `Route modules must not ${dependencyOperation(declaration)} ` +
              `app-local repository "${moduleSpecifier}"; ` +
              "depend on an injected use case or service facade.",
          },
        ];
      }
    }
    if (!hasValueDependency(declaration)) return [];
    const appLocalModule = resolveAppLocalModule(source.file, moduleSpecifier, sourceRoot, aliasedModule);
    if (appLocalModule === "lib/infra/redis") {
      if (isCompositionOwner || source.file.startsWith(`${sourceRoot}/lib/infra/`)) return [];
      return [
        {
          ruleId: "dependency-direction",
          file: source.file,
          line: lineOf(source.sourceFile, declaration),
          message:
            `Production modules must not ${valueDependencyOperation(declaration)} ` +
            `app Redis singleton "${moduleSpecifier}"; ` +
            "only composition and Redis infrastructure owners may wire it.",
        },
      ];
    }
    if (appLocalModule === "lib/logger") {
      if (
        isCompositionOwner ||
        source.file === `${sourceRoot}/app.ts` ||
        source.file === `${sourceRoot}/lib/logger.ts` ||
        isPathAtOrBelow(source.file, `${sourceRoot}/lib/logger`)
      ) {
        return [];
      }
      return [
        {
          ruleId: "dependency-direction",
          file: source.file,
          line: lineOf(source.sourceFile, declaration),
          message:
            `Production modules must not ${valueDependencyOperation(declaration)} ` +
            `app logger singleton "${moduleSpecifier}"; ` +
            "only composition, app assembly, and infrastructure owners may wire it.",
        },
      ];
    }
    if (isConcreteProviderModule(appLocalModule) || isConcreteProviderModule(aliasedModule?.path)) {
      if (isCompositionOwner) return [];
      return [
        {
          ruleId: "dependency-direction",
          file: source.file,
          line: lineOf(source.sourceFile, declaration),
          message:
            `Production modules must not ${valueDependencyOperation(declaration)} ` +
            `concrete provider "${moduleSpecifier}"; ` +
            "only composition owners may wire concrete providers.",
        },
      ];
    }
    return [];
  });
}

function collectPublicApiProductionDependencyViolations(
  graph: WorkspaceGraph,
  publicApiBoundaries: readonly PublicApiBoundary[],
): ArchitectureViolation[] {
  return publicApiBoundaries.flatMap(({ app, peers, forbiddenPackages }) => {
    const visited = new Set([app]);
    // Keep the dependency chain for diagnostics, including forbidden packages outside the workspace.
    const pending = [{ workspace: app, path: [app.name ?? app.directory] }];
    const violations: ArchitectureViolation[] = [];
    const reported = new Set<string>();
    for (const { workspace, path } of pending) {
      for (const dependency of workspace.productionDependencies) {
        const target = resolveWorkspaceDependency(graph, workspace, dependency);
        const forbiddenName = [dependency.name, target.name].find((name) => name && forbiddenPackages.has(name));
        if (forbiddenName || (target.workspace && peers.has(target.workspace))) {
          const label = forbiddenName ?? target.workspace?.directory ?? dependency.name;
          if (reported.has(label)) continue;
          reported.add(label);
          violations.push({
            ruleId: publicApiDependencyRuleId,
            file: workspace.manifestPath,
            line: dependencyDeclarationLine(workspace, dependency),
            message: `Forbidden production dependency: ${[...path, label].join(" -> ")}.`,
          });
        } else if (target.workspace && !visited.has(target.workspace)) {
          visited.add(target.workspace);
          pending.push({ workspace: target.workspace, path: [...path, target.name ?? target.workspace.directory] });
        }
      }
    }
    return violations;
  });
}

function collectProductionDependencyViolations(graph: WorkspaceGraph, workspaces: readonly WorkspaceNode[]) {
  return workspaces.flatMap((workspace) => {
    const ownerRule = workspace.name ? workspaceDependencyMatrix.get(workspace.name) : undefined;
    const isNonHttpOwner =
      (workspace.directory.startsWith("packages/") && workspace.name !== "@iam/api-core") ||
      workspace.name === "@iam/worker" ||
      workspace.name === "@iam/ops";

    return workspace.productionDependencies.flatMap((dependency) => {
      const target = resolveWorkspaceDependency(graph, workspace, dependency);
      const names = [dependency.name, target.name ?? dependency.name];
      const ruleIds: string[] = [];
      if (names.includes("@iam/test-support") || target.workspace?.iamWorkspace?.kind === "test-support") {
        ruleIds.push("test-support-ownership");
      }
      if (isNonHttpOwner && names.includes("@iam/api-core")) ruleIds.push("http-owner");
      if (ownerRule) {
        const forbiddenWorkspace =
          target.workspace &&
          target.workspace !== workspace &&
          (isApplicationWorkspace(target.workspace) ||
            (ownerRule.allowedPackages && !ownerRule.allowedPackages.includes(target.name ?? "")));
        if (forbiddenWorkspace || names.some((name) => isForbiddenPackage(name, ownerRule))) {
          ruleIds.push(ownerRule.ruleId);
        }
      }
      if (ruleIds.length === 0) return [];
      const line = dependencyDeclarationLine(workspace, dependency);
      const label =
        target.name && target.name !== dependency.name
          ? `${dependency.name} (resolves to ${target.name})`
          : dependency.name;
      return ruleIds.map(
        (ruleId): ArchitectureViolation => ({
          ruleId,
          file: workspace.manifestPath,
          line,
          message: `Forbidden production dependency: ${workspace.name ?? workspace.directory} -> ${label}.`,
        }),
      );
    });
  });
}

function isForbiddenPackage(name: string, rule: WorkspaceDependencyRule) {
  return (
    !rule.allowedPackages?.includes(name) &&
    (rule.forbiddenPackages?.includes(name) || rule.forbiddenScopes?.some((scope) => name.startsWith(`${scope}/`)))
  );
}

function findManifestProperty(expression: ts.Expression | undefined, name: string) {
  if (!expression || !ts.isObjectLiteralExpression(expression)) return undefined;
  return expression.properties.findLast(
    (property): property is ts.PropertyAssignment =>
      ts.isPropertyAssignment(property) && ts.isStringLiteral(property.name) && property.name.text === name,
  );
}

function dependencyDeclarationLine(workspace: WorkspaceNode, dependency: WorkspaceDependency) {
  const source = ts.parseJsonText(workspace.manifestPath, workspace.manifestText);
  const [statement] = source.statements;
  if (statement && ts.isExpressionStatement(statement)) {
    const section = findManifestProperty(statement.expression, dependency.section);
    const declaration = findManifestProperty(section?.initializer, dependency.name);
    if (declaration) return lineOf(source, declaration);
  }
  throw new Error(`Could not locate ${dependency.section}.${dependency.name} in ${workspace.manifestPath}`);
}

function collectDockerBuildClosureViolations(repoRoot: string, graph: WorkspaceGraph): ArchitectureViolation[] {
  const protectedManifests = new Set(
    [...graph.byManifestPath.values()].filter(isProtectedSharedPackage).map(({ manifestPath }) => manifestPath),
  );

  return [...graph.byManifestPath.values()].filter(isApplicationWorkspace).flatMap((app) => {
    const file = `${app.directory}/Dockerfile`;
    const dockerFile = join(repoRoot, file);
    if (!existsSync(dockerFile)) return [];

    const copySources = collectDockerCopySources(readFileSync(dockerFile, "utf8"));
    const copiedManifests = [...copySources].filter((source) => graph.byManifestPath.has(source));
    const closure = expandWorkspaceClosure(graph, [app.manifestPath, ...copiedManifests]);
    const imageName = app.name ?? `@iam/${posix.basename(app.directory)}`;

    return [...closure].flatMap((manifestPath): ArchitectureViolation[] => {
      const workspace = graph.byManifestPath.get(manifestPath);
      if (!workspace) return [];
      const workspaceName = workspace.name ?? workspace.directory;
      const isImageApp = manifestPath === app.manifestPath;

      if (isImageApp || protectedManifests.has(manifestPath)) {
        const directorySource = `${workspace.directory}/`;
        const requiredSources = [manifestPath];
        if (!isImageApp || !copySources.has(`${directorySource}src/`)) requiredSources.push(directorySource);

        return requiredSources
          .filter((source) => !copySources.has(source))
          .map((source) => ({
            ruleId: "docker-build-closure",
            file,
            line: 1,
            message: `Docker image ${imageName} consumes ${workspaceName} but does not COPY "${source}" from the workspace.`,
          }));
      }

      if (copySources.has(manifestPath)) return [];
      const dependencies = expandWorkspaceClosure(graph, [manifestPath]);
      if (![...dependencies].some((dependency) => protectedManifests.has(dependency))) return [];
      return [
        {
          ruleId: "docker-build-closure",
          file,
          line: 1,
          message:
            `Docker image ${imageName} reaches protected architecture workspaces through ${workspaceName} ` +
            `but does not COPY "${manifestPath}" from the workspace.`,
        },
      ];
    });
  });
}

function collectDockerCopySources(content: string) {
  return new Set(
    content.split(/\r?\n/u).flatMap((line) => {
      const match = /^\s*COPY\s+(\S+)\s+\S+\s*$/u.exec(line);
      const source = match?.[1]?.replace(/^\.\//u, "");
      return source ? [source] : [];
    }),
  );
}

function hasValueDependency(declaration: StaticDependencyDeclaration) {
  if (ts.isImportTypeNode(declaration)) return false;
  if (ts.isCallExpression(declaration)) return true;
  if (ts.isImportEqualsDeclaration(declaration)) return !declaration.isTypeOnly;
  if (ts.isExportDeclaration(declaration)) {
    if (declaration.isTypeOnly) return false;
    if (!declaration.exportClause || !ts.isNamedExports(declaration.exportClause)) return true;
    return declaration.exportClause.elements.some((element) => !element.isTypeOnly);
  }
  const clause = declaration.importClause;
  if (!clause) return true;
  if (clause.isTypeOnly) return false;
  if (clause.name) return true;
  if (!clause.namedBindings) return false;
  if (ts.isNamespaceImport(clause.namedBindings)) return true;
  return clause.namedBindings.elements.some((element) => !element.isTypeOnly);
}

function dependencyOperation(declaration: StaticDependencyDeclaration) {
  return ts.isExportDeclaration(declaration) ? "re-export" : "import";
}

function valueDependencyOperation(declaration: StaticDependencyDeclaration) {
  return `value-${dependencyOperation(declaration)}`;
}

type AliasedAppModule = Readonly<{ sourceRoot: string; path: string }>;

function isConcreteProviderModule(path: string | undefined) {
  return /^(?:routes|services)\/.+\.(?:repository|service)$/u.test(path ?? "");
}

function isApplicationUseCaseModule(normalizedModule: string, aliasedModule: AliasedAppModule | undefined) {
  return (
    aliasedModule?.path === "use-cases" ||
    aliasedModule?.path.startsWith("use-cases/") === true ||
    (normalizedModule.startsWith(".") && normalizedModule.split("/").includes("use-cases"))
  );
}

function resolveAppLocalModule(
  sourceFile: string,
  moduleSpecifier: string,
  sourceRoot: string | undefined,
  aliasedModule: AliasedAppModule | undefined,
) {
  if (!sourceRoot) return undefined;
  if (aliasedModule?.sourceRoot === sourceRoot) return aliasedModule.path;
  if (!moduleSpecifier.startsWith(".")) return undefined;
  const appRelativeFile = sourceFile.slice(sourceRoot.length + 1);
  return normalizeStaticModulePath(posix.normalize(posix.join(posix.dirname(appRelativeFile), moduleSpecifier)));
}

function isAppLocalRepositoryModule(normalizedModule: string, aliasedModule: AliasedAppModule | undefined) {
  return normalizedModule.endsWith(".repository") && (normalizedModule.startsWith(".") || aliasedModule !== undefined);
}

function resolveAliasedAppModule(
  normalizedModule: string,
  layeredBackendSourceRoots: readonly string[],
): AliasedAppModule | undefined {
  for (const sourceRoot of layeredBackendSourceRoots) {
    const app = posix.basename(posix.dirname(sourceRoot));
    for (const prefix of [`@${app}`, `~${app}/src`]) {
      if (normalizedModule === prefix) return { sourceRoot, path: "" };
      if (normalizedModule.startsWith(`${prefix}/`)) {
        return { sourceRoot, path: normalizedModule.slice(prefix.length + 1) };
      }
    }
  }
  return undefined;
}

function normalizeStaticModulePath(modulePath: string) {
  const withoutExtension = stripSourceExtension(modulePath);
  return withoutExtension.endsWith("/index") ? withoutExtension.slice(0, -"/index".length) : withoutExtension;
}

function stripSourceExtension(modulePath: string) {
  return modulePath.replace(/\.(?:[cm]?[jt]s|[jt]sx)$/u, "");
}

function isPathAtOrBelow(path: string, prefix: string) {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function referencedTypeName(type: ts.TypeNode, sourceFile: ts.SourceFile) {
  if (ts.isTypeReferenceNode(type)) return type.typeName.getText(sourceFile);
  return type.getText(sourceFile);
}

function isConcreteRepositoryModule(moduleSpecifier: string) {
  return (
    moduleSpecifier.endsWith(".repository") ||
    moduleSpecifier.endsWith(".repository.ts") ||
    moduleSpecifier.split("/").includes("repositories")
  );
}

function lineOf(sourceFile: ts.SourceFile, node: ts.Node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function compareViolations(left: ArchitectureViolation, right: ArchitectureViolation) {
  return (
    compareText(left.ruleId, right.ruleId) ||
    compareText(left.file, right.file) ||
    left.line - right.line ||
    compareText(left.message, right.message)
  );
}

function compareText(left: string, right: string) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function toPosixPath(path: string) {
  return path.split(sep).join("/");
}

if (import.meta.main) {
  const repoRoot = resolve(process.argv[2] ?? join(import.meta.dirname, ".."));
  const violations = analyzeRepositoryArchitecture(repoRoot);

  if (violations.length === 0) {
    console.log("Architecture guard passed: no violations.");
  } else {
    console.error(
      `Architecture guard failed with ${violations.length} ${violations.length === 1 ? "violation" : "violations"}:`,
    );
    for (const violation of violations) {
      console.error(`- [${violation.ruleId}] ${violation.file}:${violation.line} ${violation.message}`);
    }
    process.exitCode = 1;
  }
}
