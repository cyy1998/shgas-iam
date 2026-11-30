import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

export const testPostgresUrlEnv = "IAM_TEST_POSTGRES_URL";
export const testRedisUrlEnv = "IAM_TEST_REDIS_URL";

type IntegrationResources = { postgres?: true; redis?: true };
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
  requiresApisix: boolean;
};

const gatewayApisixWorkspace = "@iam/gateway-apisix";
const gatewayApisixIntegrationFiles = new Set([
  "test-integration/preview/preview.integration.test.ts",
  "test-integration/publication/publication.integration.test.ts",
  "test-integration/publication/seven-kinds.integration.test.ts",
  "test-integration/runtime/publication-lifecycle.integration.test.ts",
]);

export function parseIntegrationConcurrency(value: string, option: string) {
  const concurrency = Number(value);
  if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(concurrency)) {
    throw new Error(`${option} requires a positive integer`);
  }
  return concurrency;
}

function integrationResources(manifest: IntegrationManifest): IntegrationResources | undefined {
  const declaration = manifest.iamTest?.integration;
  if (declaration === undefined) return undefined;
  if (!declaration || typeof declaration !== "object" || Array.isArray(declaration)) {
    throw new Error(`Invalid Integration declaration for ${manifest.name}`);
  }
  const resources: IntegrationResources = {};
  for (const [service, enabled] of Object.entries(declaration)) {
    if ((service !== "postgres" && service !== "redis") || typeof enabled !== "boolean") {
      throw new Error(`Invalid ${service} resource declaration for ${manifest.name}`);
    }
    if (enabled) resources[service] = true;
  }
  return resources;
}

export function parseIntegrationArguments(args: string[]): IntegrationOptions {
  const { values, tokens } = parseArgs({
    args: args[0] === "--" ? args.slice(1) : args,
    options: {
      workspace: { type: "string", multiple: true },
      file: { type: "string", multiple: true },
      concurrency: { type: "string", multiple: true },
      "timeout-ms": { type: "string", multiple: true },
      "cleanup-timeout-ms": { type: "string", multiple: true },
    },
    tokens: true,
  });
  if (tokens.some((token) => token.kind === "option-terminator"))
    throw new Error("Unexpected Integration argument: --");
  const { workspace: workspaces = [], file: files = [], concurrency = [] } = values;
  if (workspaces.includes("")) throw new Error("--workspace requires a value");
  if (files.includes("")) throw new Error("--file requires a value");
  if (concurrency.length > 1) throw new Error("--concurrency may be supplied once");
  const [concurrencyValue] = concurrency;
  return {
    workspaces,
    files,
    concurrency:
      concurrencyValue === undefined ? undefined : parseIntegrationConcurrency(concurrencyValue, "--concurrency"),
    timeoutMs: parseTimeouts(values["timeout-ms"], "--timeout-ms") ?? 30 * 60_000,
    cleanupTimeoutMs: parseTimeouts(values["cleanup-timeout-ms"], "--cleanup-timeout-ms") ?? 30_000,
  };
}

function parseTimeouts(values: string[] | undefined, option: string) {
  let timeout: number | undefined;
  for (const value of values ?? []) {
    timeout = Number(value);
    if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new Error(`${option} requires a positive integer`);
  }
  return timeout;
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

    const selectedFiles = options.files.length > 0 ? [...files] : candidates;
    tasks.push({
      name: owner.name,
      directory: owner.directory,
      resources,
      files: selectedFiles,
      requiresApisix:
        owner.name === gatewayApisixWorkspace && selectedFiles.some((file) => gatewayApisixIntegrationFiles.has(file)),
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
