import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

export const testPostgresUrlEnv = "IAM_TEST_POSTGRES_URL";
export const testRedisUrlEnv = "IAM_TEST_REDIS_URL";

type IntegrationResources = { postgres?: true; redis?: true; apisix?: true };
type IntegrationManifest = { name: string; iamTest?: { integration?: unknown } };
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
};

const resourceKeys = new Set(["postgres", "redis", "apisix"]);

export function parsePositiveInt(value: string, option: string) {
  const parsed = Number(value);
  if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(parsed)) {
    throw new Error(`${option} requires a positive integer`);
  }
  return parsed;
}

function integrationResources(manifest: IntegrationManifest): IntegrationResources | undefined {
  const declaration = manifest.iamTest?.integration;
  if (declaration === undefined) return undefined;
  if (!declaration || typeof declaration !== "object" || Array.isArray(declaration)) {
    throw new Error(`Invalid Integration declaration for ${manifest.name}`);
  }
  const resources: IntegrationResources = {};
  for (const [service, enabled] of Object.entries(declaration)) {
    if (!resourceKeys.has(service) || enabled !== true) {
      throw new Error(`Invalid ${service} resource declaration for ${manifest.name}`);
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

export function selectIntegrationTasks(root: string, options: IntegrationSelection): IntegrationTask[] {
  const manifestPaths: string[] = [];
  for (const directory of ["apps", "packages"]) {
    if (!existsSync(join(root, directory))) continue;
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true }))
      if (entry.isDirectory()) manifestPaths.push(`${directory}/${entry.name}/package.json`);
  }
  const owners = manifestPaths
    .filter((path) => existsSync(join(root, path)))
    .map((path) => {
      const manifest: IntegrationManifest = JSON.parse(readFileSync(join(root, path), "utf8"));
      return { name: manifest.name, directory: path.slice(0, -"/package.json".length), manifest };
    });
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
    const candidates = globSync("test-integration/**/*.integration.test.ts", { cwd: ownerRoot }).sort();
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

    const resources = integrationResources(owner.manifest);
    if (candidates.length === 0) {
      if (resources) throw new Error(`No Integration tests for declared resources in ${owner.name}`);
      continue;
    }
    if (!resources)
      throw new Error(`Integration tests have no resource declaration in ${owner.name}: ${candidates[0]}`);

    tasks.push({
      name: owner.name,
      directory: owner.directory,
      resources,
      files: options.files.length > 0 ? [...files] : candidates,
    });
  }

  for (const file of options.files)
    if (!matchedFiles.has(file)) throw new Error(`File does not match the selected workspace: ${file}`);
  if (tasks.length === 0) throw new Error("No Integration tests match the selection");
  for (const workspace of options.workspaces)
    if (!tasks.some((task) => matchesWorkspace(task, workspace)))
      throw new Error(`No Integration tests match workspace ${workspace}`);
  return tasks;
}
