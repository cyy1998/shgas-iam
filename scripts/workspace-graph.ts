import { globSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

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
  if (!isMapping(config)) throw new Error("Expected a workspace configuration mapping in pnpm-workspace.yaml");
  const patterns = Object.hasOwn(config, "packages") ? config.packages : ["**"];
  if (!Array.isArray(patterns) || patterns.some((pattern) => typeof pattern !== "string" || !pattern.trim())) {
    throw new Error("Expected a list of nonempty workspace globs in pnpm-workspace.yaml packages");
  }
  return patterns;
}

function findWorkspaceManifests(repoRoot: string, content: string): string[] {
  const include: string[] = [];
  const exclude: string[] = [];
  for (const pattern of readWorkspacePatterns(content)) {
    const negative = pattern.startsWith("!");
    const directory = (negative ? pattern.slice(1) : pattern).replace(/^(?:\.\/)+|\/+$/gu, "");
    (negative ? exclude : include).push(directory ? `${directory}/package.json` : "package.json");
  }
  const manifests = globSync(include, {
    cwd: repoRoot,
    exclude: [...exclude, "**/node_modules", "**/bower_components", "**/.git"],
  });
  return [...new Set(manifests)].filter((path) => path !== "package.json").sort();
}

function dependencyEntries(manifest: Record<string, unknown>, sections: readonly DependencySection[]) {
  return sections.flatMap((section) => {
    const deps = manifest[section];
    if (!isMapping(deps)) return [];
    return Object.entries(deps).flatMap(([name, specifier]) =>
      typeof specifier === "string" ? [{ section, name, specifier }] : [],
    );
  });
}

function readWorkspaceMetadata(metadata: unknown): WorkspaceMetadata | undefined {
  if (!isMapping(metadata)) return undefined;
  const kind = workspaceKinds.find((item) => item === metadata.kind);
  if (!kind) return undefined;
  if (!Object.hasOwn(metadata, "architecture")) return { kind };
  const tier = isMapping(metadata.architecture) ? metadata.architecture.tier : undefined;
  if (tier === "public-api" || tier === "layered-backend") return { kind, architecture: { tier } };
}

export function collectWorkspaceGraph(repoRoot: string): WorkspaceGraph {
  const content = readFileSync(join(repoRoot, "pnpm-workspace.yaml"), "utf8");
  const byName = new Map<string, WorkspaceNode>();
  const byManifestPath = new Map<string, WorkspaceNode>();
  const invalidManifests = new Set<string>();

  for (const manifestPath of findWorkspaceManifests(repoRoot, content)) {
    const manifestText = readFileSync(join(repoRoot, manifestPath), "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifestText);
    } catch {
      invalidManifests.add(manifestPath);
      continue;
    }
    if (!isMapping(parsed)) {
      invalidManifests.add(manifestPath);
      continue;
    }
    const iamWorkspace = readWorkspaceMetadata(parsed.iamWorkspace);
    if (Object.hasOwn(parsed, "iamWorkspace") && !iamWorkspace) {
      invalidManifests.add(manifestPath);
      continue;
    }
    const node: WorkspaceNode = {
      name: typeof parsed.name === "string" ? parsed.name : undefined,
      directory: posix.dirname(manifestPath),
      manifestPath,
      manifest: parsed,
      manifestText,
      iamWorkspace,
      buildDependencies: dependencyEntries(parsed, buildDependencySections).filter(({ specifier }) =>
        specifier.startsWith("workspace:"),
      ),
      productionDependencies: dependencyEntries(parsed, productionDependencySections),
    };
    if (node.name) byName.set(node.name, node);
    byManifestPath.set(manifestPath, node);
  }
  return { byName, byManifestPath, invalidManifests };
}

export function resolveWorkspaceDependency(
  graph: WorkspaceGraph,
  from: WorkspaceNode,
  { name, specifier }: WorkspaceDependency,
) {
  const relPath = /^workspace:(\.\.?(?:\/.*)?)$/u.exec(specifier)?.[1];
  if (relPath) {
    const workspace = graph.byManifestPath.get(posix.join(from.directory, relPath, "package.json"));
    return { name: workspace?.name, workspace };
  }
  const targetName = /^(?:npm|workspace):((?:@[^/@]+\/)?[^@/:]+)(?:@|$)/u.exec(specifier)?.[1] ?? name;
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
