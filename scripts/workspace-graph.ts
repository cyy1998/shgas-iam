import { existsSync, globSync, readFileSync, realpathSync } from "node:fs";
import { join, posix, relative, resolve, sep } from "node:path";

const workspaceKinds = ["backend", "frontend", "cli", "test-support", "e2e"] as const;
type WorkspaceKind = (typeof workspaceKinds)[number];
type WorkspaceTier = "public-api" | "layered-backend";

type WorkspaceMetadata = Readonly<{
  kind: WorkspaceKind;
  architecture?: Readonly<{ tier: WorkspaceTier }>;
}>;

const buildDependencySections = ["dependencies", "devDependencies", "optionalDependencies"] as const;
const productionDependencySections = ["dependencies", "optionalDependencies", "peerDependencies"] as const;
type DependencySection = (typeof buildDependencySections)[number] | (typeof productionDependencySections)[number];

export type WorkspaceDependency = Readonly<{
  section: DependencySection;
  name: string;
  specifier: string;
}>;

export type WorkspaceNode = Readonly<{
  name: string | undefined;
  directory: string;
  manifestPath: string;
  manifest: Readonly<Record<string, unknown>>;
  manifestText: string;
  iamWorkspace: WorkspaceMetadata | undefined;
  buildDependencies: readonly WorkspaceDependency[];
  productionDependencies: readonly WorkspaceDependency[];
}>;

export type WorkspaceGraph = Readonly<{
  repoRoot: string;
  byName: ReadonlyMap<string, WorkspaceNode>;
  byManifestPath: ReadonlyMap<string, WorkspaceNode>;
  invalidManifests: ReadonlySet<string>;
}>;

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readWorkspacePatterns(content: string): string[] {
  let config: unknown;
  try {
    config = Bun.YAML.parse(content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not parse pnpm-workspace.yaml: ${message}`, { cause: error });
  }
  if (!isMapping(config)) {
    throw new Error("Expected a workspace configuration mapping in pnpm-workspace.yaml");
  }
  const patterns = Object.hasOwn(config, "packages") ? config.packages : ["**"];
  if (!Array.isArray(patterns) || patterns.some((pattern) => typeof pattern !== "string" || !pattern.trim())) {
    throw new Error("Expected a list of nonempty workspace globs in pnpm-workspace.yaml packages");
  }
  return patterns;
}

function findWorkspaceManifests(repoRoot: string, content: string) {
  const include: string[] = [];
  const excludedDirectories = ["**/node_modules", "**/bower_components", "**/.git"];
  const exclude: string[] = [];
  for (const pattern of readWorkspacePatterns(content)) {
    const negative = pattern.startsWith("!");
    const directory = (negative ? pattern.slice(1) : pattern).replace(/^(?:\.\/)+|\/+$/gu, "");
    const manifestPattern = directory ? `${directory}/package.json` : "package.json";
    (negative ? exclude : include).push(manifestPattern);
  }
  const manifestPaths = globSync(include, { cwd: repoRoot, exclude: [...exclude, ...excludedDirectories] });
  return [...new Set(manifestPaths)].filter((path) => path !== "package.json").sort();
}

function dependencyEntries(manifest: Record<string, unknown>, sections: readonly DependencySection[]) {
  return sections.flatMap((section) => {
    const dependencies = manifest[section];
    if (!isMapping(dependencies)) return [];
    return Object.entries(dependencies).flatMap(([name, specifier]) =>
      typeof specifier === "string" ? [{ section, name, specifier }] : [],
    );
  });
}

function parseManifest(content: string) {
  try {
    const manifest: unknown = JSON.parse(content);
    return isMapping(manifest) ? manifest : undefined;
  } catch {
    return undefined;
  }
}

function readWorkspaceMetadata(metadata: unknown): WorkspaceMetadata | undefined {
  if (!isMapping(metadata)) return undefined;
  const kind = workspaceKinds.find((kind) => kind === metadata.kind);
  if (!kind) return undefined;
  if (!Object.hasOwn(metadata, "architecture")) return { kind };
  const tier = isMapping(metadata.architecture) ? metadata.architecture.tier : undefined;
  if (tier === "public-api" || tier === "layered-backend") return { kind, architecture: { tier } };
}

export function collectWorkspaceGraph(repoRoot: string): WorkspaceGraph {
  repoRoot = realpathSync(repoRoot);
  const content = readFileSync(join(repoRoot, "pnpm-workspace.yaml"), "utf8");
  const byName = new Map<string, WorkspaceNode>();
  const byManifestPath = new Map<string, WorkspaceNode>();
  const invalidManifests = new Set<string>();
  for (const manifestPath of findWorkspaceManifests(repoRoot, content)) {
    const manifestText = readFileSync(join(repoRoot, manifestPath), "utf8");
    const manifest = parseManifest(manifestText);
    if (!manifest) {
      invalidManifests.add(manifestPath);
      continue;
    }
    const iamWorkspace = readWorkspaceMetadata(manifest.iamWorkspace);
    if (Object.hasOwn(manifest, "iamWorkspace") && !iamWorkspace) {
      invalidManifests.add(manifestPath);
      continue;
    }
    const node: WorkspaceNode = {
      name: typeof manifest.name === "string" ? manifest.name : undefined,
      directory: posix.dirname(manifestPath),
      manifestPath,
      manifest,
      manifestText,
      iamWorkspace,
      buildDependencies: dependencyEntries(manifest, buildDependencySections).filter(({ specifier }) =>
        /^(?:workspace|link|file):/u.test(specifier),
      ),
      productionDependencies: dependencyEntries(manifest, productionDependencySections),
    };
    if (node.name) byName.set(node.name, node);
    byManifestPath.set(manifestPath, node);
  }
  return { repoRoot, byName, byManifestPath, invalidManifests };
}

export function resolveWorkspaceDependency(
  graph: WorkspaceGraph,
  from: WorkspaceNode,
  dependency: WorkspaceDependency,
) {
  const { name, specifier } = dependency;
  const workspacePath =
    /^(?:link|file):(.+)$/u.exec(specifier)?.[1] ?? /^workspace:(\.{1,2}(?:\/.*)?|\/.*)$/u.exec(specifier)?.[1];
  if (workspacePath) {
    const target = resolve(graph.repoRoot, from.directory, workspacePath, "package.json");
    const workspace = existsSync(target)
      ? graph.byManifestPath.get(relative(graph.repoRoot, realpathSync(target)).split(sep).join("/"))
      : undefined;
    return { name: workspace?.name, workspace };
  }
  const targetName =
    /^npm:((?:@[^/@]+\/)?[^@/:]+)(?:@|$)/u.exec(specifier)?.[1] ??
    /^workspace:((?:@[^/@]+\/)?[^@/:]+)@/u.exec(specifier)?.[1] ??
    name;
  return { name: targetName, workspace: graph.byName.get(targetName) };
}

export function selectWorkspaces(
  graph: WorkspaceGraph,
  { kind, tier }: { kind?: WorkspaceKind; tier?: WorkspaceTier },
) {
  return [...graph.byManifestPath.values()].filter(({ iamWorkspace }) => {
    if (kind && iamWorkspace?.kind !== kind) return false;
    const declaredTier = iamWorkspace?.architecture?.tier;
    return !tier || tier === declaredTier || (tier === "layered-backend" && declaredTier === "public-api");
  });
}

export function expandWorkspaceClosure(graph: WorkspaceGraph, manifestPaths: Iterable<string>) {
  const closure = new Set(manifestPaths);
  // Set iteration also visits paths added during the walk.
  for (const manifestPath of closure) {
    const node = graph.byManifestPath.get(manifestPath);
    if (!node) continue;
    for (const dependency of node.buildDependencies) {
      const { workspace: target } = resolveWorkspaceDependency(graph, node, dependency);
      if (target) closure.add(target.manifestPath);
    }
  }
  return closure;
}
