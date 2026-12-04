import { globSync, readFileSync } from "node:fs";
import { join, posix, sep } from "node:path";

const workspaceKinds = ["backend", "frontend", "cli", "test-support", "e2e"] as const;
type WorkspaceKind = (typeof workspaceKinds)[number];
type WorkspaceTier = "public-api" | "layered-backend";

type WorkspaceMetadata = Readonly<{
  kind: WorkspaceKind;
  architecture?: Readonly<{ tier: WorkspaceTier }>;
}>;

const buildDependencySections = ["dependencies", "devDependencies", "optionalDependencies"] as const;
const productionDependencySections = ["dependencies", "optionalDependencies", "peerDependencies"] as const;

export type WorkspaceNode = Readonly<{
  name: string | undefined;
  directory: string;
  manifestPath: string;
  manifestText: string;
  iamWorkspace: WorkspaceMetadata | undefined;
  buildDependencies: readonly string[];
  dependencies: readonly string[];
  productionDependencies: readonly string[];
}>;

export type WorkspaceGraph = Readonly<{
  byName: ReadonlyMap<string, WorkspaceNode>;
  byManifestPath: ReadonlyMap<string, WorkspaceNode>;
  invalidManifests: ReadonlySet<string>;
}>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function collectDependencyNames(
  manifest: Record<string, unknown>,
  sections: readonly string[],
  workspaceOnly = false,
): string[] {
  const names = new Set<string>();
  for (const section of sections) {
    const deps = manifest[section];
    if (!isRecord(deps)) continue;
    for (const [name, specifier] of Object.entries(deps)) {
      if (typeof specifier === "string" && (!workspaceOnly || specifier.startsWith("workspace:"))) {
        names.add(name);
      }
    }
  }
  return [...names];
}

function readWorkspaceMetadata(metadata: unknown): WorkspaceMetadata | undefined {
  if (!isRecord(metadata)) return undefined;
  const kind = workspaceKinds.find((item) => item === metadata.kind);
  if (!kind) return undefined;
  if (!Object.hasOwn(metadata, "architecture")) return { kind };
  const tier = isRecord(metadata.architecture) ? metadata.architecture.tier : undefined;
  if (tier === "public-api" || tier === "layered-backend") return { kind, architecture: { tier } };
}

export function collectWorkspaceGraph(repoRoot: string): WorkspaceGraph {
  const config = Bun.YAML.parse(readFileSync(join(repoRoot, "pnpm-workspace.yaml"), "utf8"));
  const patterns = isRecord(config) && Array.isArray(config.packages) ? config.packages : undefined;
  if (!patterns || patterns.some((pattern): pattern is never => typeof pattern !== "string" || !pattern.trim())) {
    throw new Error("Expected a list of nonempty workspace globs in pnpm-workspace.yaml packages");
  }
  const manifests = globSync(
    patterns.map((pattern: string) => `${pattern.replace(/^(?:\.\/)+|\/+$/gu, "")}/package.json`),
    { cwd: repoRoot, exclude: ["**/node_modules", "**/.git"] },
  )
    .map((manifestPath) => manifestPath.split(sep).join("/"))
    .sort();

  const byName = new Map<string, WorkspaceNode>();
  const byManifestPath = new Map<string, WorkspaceNode>();
  const invalidManifests = new Set<string>();

  for (const manifestPath of new Set(manifests)) {
    const manifestText = readFileSync(join(repoRoot, manifestPath), "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifestText);
    } catch {
      invalidManifests.add(manifestPath);
      continue;
    }
    const iamWorkspace = isRecord(parsed) ? readWorkspaceMetadata(parsed.iamWorkspace) : undefined;
    if (!isRecord(parsed) || (Object.hasOwn(parsed, "iamWorkspace") && !iamWorkspace)) {
      invalidManifests.add(manifestPath);
      continue;
    }
    const node: WorkspaceNode = {
      name: typeof parsed.name === "string" ? parsed.name : undefined,
      directory: posix.dirname(manifestPath),
      manifestPath,
      manifestText,
      iamWorkspace,
      buildDependencies: collectDependencyNames(parsed, buildDependencySections, true),
      dependencies: collectDependencyNames(parsed, ["dependencies"]),
      productionDependencies: collectDependencyNames(parsed, productionDependencySections),
    };
    if (node.name) byName.set(node.name, node);
    byManifestPath.set(manifestPath, node);
  }
  return { byName, byManifestPath, invalidManifests };
}

export function selectWorkspaces(graph: WorkspaceGraph, tier: WorkspaceTier) {
  return [...graph.byManifestPath.values()].filter(({ iamWorkspace }) => {
    const declared = iamWorkspace?.architecture?.tier;
    return declared === tier || (tier === "layered-backend" && declared === "public-api");
  });
}

export function expandWorkspaceClosure(
  graph: WorkspaceGraph,
  manifestPaths: Iterable<string>,
  mode: "all" | "production",
) {
  const closure = new Set(manifestPaths);
  for (const manifestPath of closure) {
    const node = graph.byManifestPath.get(manifestPath);
    if (!node) continue;
    const dependencies = mode === "production" ? node.productionDependencies : node.buildDependencies;
    for (const dep of dependencies) {
      const target = graph.byName.get(dep);
      if (target) closure.add(target.manifestPath);
    }
  }
  return closure;
}
