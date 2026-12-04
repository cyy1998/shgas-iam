import { globSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { collectWorkspaceGraph, type WorkspaceGraph } from "../workspace-graph.ts";

export const testPostgresUrlEnv = "IAM_TEST_POSTGRES_URL";
export const testRedisUrlEnv = "IAM_TEST_REDIS_URL";

type IntegrationResources = { postgres?: true; redis?: true; apisix?: true };
type IntegrationSelection = { workspaces: string[]; files: string[] };
type IntegrationOptions = IntegrationSelection & {
  concurrency?: number;
  timeoutMs: number;
  cleanupTimeoutMs: number;
};
export type IntegrationTask = {
  name: string;
  directory: string;
  resources: IntegrationResources;
  files: string[];
  shard?: number;
};

const resourceKeys = new Set(["postgres", "redis", "apisix"]);

export function parsePositiveInt(value: string, option: string) {
  const parsed = Number(value);
  if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(parsed)) {
    throw new Error(`${option} requires a positive integer`);
  }
  return parsed;
}

function integrationResources(name: string, declaration: unknown): IntegrationResources | undefined {
  if (declaration === undefined) return undefined;
  if (!declaration || typeof declaration !== "object" || Array.isArray(declaration)) {
    throw new Error(`Invalid Integration declaration for ${name}`);
  }
  const resources: IntegrationResources = {};
  for (const [service, enabled] of Object.entries(declaration)) {
    if (!resourceKeys.has(service) || enabled !== true) {
      throw new Error(`Invalid ${service} resource declaration for ${name}`);
    }
    resources[service as keyof IntegrationResources] = true;
  }
  return resources;
}

export function parseIntegrationArguments(args: string[]): IntegrationOptions {
  const { values } = parseArgs({
    args: args[0] === "--" ? args.slice(1) : args,
    options: {
      workspace: { type: "string", multiple: true },
      file: { type: "string", multiple: true },
      concurrency: { type: "string" },
      "timeout-ms": { type: "string" },
      "cleanup-timeout-ms": { type: "string" },
    },
    allowPositionals: false,
  });
  const workspaces = values.workspace ?? [];
  const files = values.file ?? [];
  if (workspaces.includes("")) throw new Error("--workspace requires a value");
  if (files.includes("")) throw new Error("--file requires a value");
  return {
    workspaces,
    files,
    concurrency: values.concurrency === undefined ? undefined : parsePositiveInt(values.concurrency, "--concurrency"),
    timeoutMs:
      values["timeout-ms"] === undefined ? 30 * 60_000 : parsePositiveInt(values["timeout-ms"], "--timeout-ms"),
    cleanupTimeoutMs:
      values["cleanup-timeout-ms"] === undefined
        ? 30_000
        : parsePositiveInt(values["cleanup-timeout-ms"], "--cleanup-timeout-ms"),
  };
}

export function discoverIntegrationWorkspaces(root: string, graph: WorkspaceGraph) {
  return [...graph.byManifestPath.values()].map(({ name, directory, manifestPath, manifestText }) => {
    const manifest: { iamTest?: { integration?: unknown; integrationShards?: unknown } } = JSON.parse(manifestText);
    return {
      name: name ?? directory,
      directory,
      manifestPath,
      declaration: manifest.iamTest?.integration,
      shards: manifest.iamTest?.integrationShards,
      candidates: globSync("test-integration/**/*.integration.test.ts", { cwd: join(root, directory) }).sort(),
    };
  });
}

export function validateIntegrationManifest({
  name,
  declaration,
  candidates,
  shards,
}: ReturnType<typeof discoverIntegrationWorkspaces>[number]) {
  const resources = integrationResources(name, declaration);
  if (candidates.length > 0 && !resources)
    throw new Error(`Integration tests have no iamTest.integration declaration in ${name}: ${candidates[0]}`);
  if (candidates.length === 0 && resources) throw new Error(`No Integration tests for iamTest.integration in ${name}`);
  if (
    shards !== undefined &&
    (!resources || resources.apisix || typeof shards !== "number" || !Number.isSafeInteger(shards) || shards < 1)
  ) {
    throw new Error(`Invalid iamTest.integrationShards for ${name}`);
  }
  return resources;
}

function partitionIntegrationTask(root: string, task: IntegrationTask, shardCount: number): IntegrationTask[] {
  const count = Math.min(shardCount, task.files.length);
  if (count <= 1) return [task];
  const files = task.files
    .map((file) => ({ file, size: statSync(join(root, task.directory, file)).size }))
    .sort((left, right) => right.size - left.size);
  const shards = Array.from({ length: count }, (_, index) => ({
    task: { ...task, shard: index + 1, files: [] as string[] },
    size: 0,
  }));
  for (const { file, size } of files) {
    const shard = shards.reduce((smallest, candidate) => (candidate.size < smallest.size ? candidate : smallest));
    shard.task.files.push(file);
    shard.size += size;
  }
  return shards.map(({ task }) => ({ ...task, files: task.files.sort() }));
}

export function selectIntegrationTasks(root: string, options: IntegrationSelection): IntegrationTask[] {
  const graph = collectWorkspaceGraph(root);
  if (graph.invalidManifests.size > 0) {
    throw new Error(`Invalid workspace manifests: ${[...graph.invalidManifests].join(", ")}`);
  }
  const owners = discoverIntegrationWorkspaces(root, graph);
  const matchesWorkspace = (owner: { name: string; directory: string }, workspace: string) =>
    owner.name === workspace || owner.directory === workspace;
  for (const workspace of options.workspaces)
    if (!owners.some((owner) => matchesWorkspace(owner, workspace))) {
      throw new Error(`Unknown workspace: ${workspace}`);
    }

  const tasks: IntegrationTask[] = [];
  const matchedFiles = new Set<string>();
  for (const owner of owners) {
    if (options.workspaces.length > 0 && !options.workspaces.some((workspace) => matchesWorkspace(owner, workspace))) {
      continue;
    }
    const ownerRoot = join(root, owner.directory);
    const { candidates } = owner;
    const files = new Set<string>();
    for (const file of options.files) {
      const paths = isAbsolute(file) ? [file] : [resolve(root, file), resolve(ownerRoot, file)];
      for (const path of paths) {
        const local = relative(ownerRoot, path);
        if (candidates.includes(local)) {
          files.add(local);
          matchedFiles.add(file);
        }
      }
    }
    if (options.files.length > 0 && files.size === 0) continue;

    const resources = validateIntegrationManifest(owner);
    if (!resources) continue;

    const task = {
      name: owner.name,
      directory: owner.directory,
      resources,
      files: options.files.length > 0 ? [...files] : candidates,
    };
    tasks.push(...partitionIntegrationTask(root, task, typeof owner.shards === "number" ? owner.shards : 1));
  }

  for (const file of options.files)
    if (!matchedFiles.has(file)) throw new Error(`File does not match the selected workspace: ${file}`);
  if (tasks.length === 0) throw new Error("No Integration tests match the selection");
  for (const workspace of options.workspaces)
    if (!tasks.some((task) => matchesWorkspace(task, workspace)))
      throw new Error(`No Integration tests match workspace ${workspace}`);
  return tasks;
}
