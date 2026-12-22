import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import ts from "typescript";
import { ENTRY_DEFINITIONS, STRUCTURAL_CONTRACTS, STRUCTURAL_FILE_VARS } from "../docker/entrypoint/secrets.mjs";
import { bundleFile, entrypointRoles } from "./entrypoint-audit.ts";
import { collectWorkspaceGraph } from "./workspace-graph.ts";

export type EnvNameViolation = Readonly<{ file: string; line: number; message: string }>;

type AppEnvConfig = Readonly<{
  kind: "backend" | "frontend";
  prefix: string;
  envFile?: string;
  allowedKeys?: readonly string[];
}>;

const appEnvConfigs = new Map<string, AppEnvConfig>([
  ["apps/gateway", { kind: "backend", prefix: "IAM_GATEWAY_", envFile: "src/platform/env.ts", allowedKeys: [] }],
  ["apps/admin", { kind: "frontend", prefix: "IAM_ADMIN_WEB_" }],
  ["apps/sso", { kind: "frontend", prefix: "IAM_SSO_WEB_" }],
]);

const backendPrefixes = {
  auth: "IAM_AUTH_API_",
  sso: "IAM_SSO_API_",
  integration: "IAM_INTEGRATION_API_",
  admin: "IAM_ADMIN_API_",
  worker: "IAM_WORKER_",
  ops: "IAM_OPS_",
};

const viteBuiltInEnvKeys = new Set(["BASE_URL", "MODE", "DEV", "PROD", "SSR"]);
const initialSecretsFile = "apps/iam-backend/src/directory/initialization/source.ts";
const entrypointFile = "docker/entrypoint/secrets.mjs";
const compositeKey = /_(?:DATABASE_URL|REDIS_URL|JWK_JSON|PRIVATE_KEYS_JSON|PEPPERS_JSON)$/u;
const singleFieldKey = /_(?:SECRET|PASSWORD|SIGNATURE_KEY|ADMIN_KEY)$/u;
type RoleSchema = { file: string; prefix: string; keys: Map<string, number> };

export function analyzeRepositoryEnvNames(repoRoot: string): EnvNameViolation[] {
  const root = resolve(repoRoot);
  const violations: EnvNameViolation[] = [];
  const add = (file: string, line: number, message: string) => violations.push({ file, line, message });
  const schemas = new Map<string, RoleSchema>();
  function checkBackend(role: string, file: string, prefix: string) {
    const keys = new Map<string, number>();
    checkRawEnvSchema(root, file, prefix, keys, add);
    checkBackendProcessEnvBoundary(root, file, add);
    schemas.set(role, { file, prefix, keys });
  }

  const graph = collectWorkspaceGraph(root);
  for (const file of graph.invalidManifests) add(file, 1, "invalid workspace manifest");
  for (const { directory, manifestPath, iamWorkspace } of graph.byManifestPath.values()) {
    const kind = iamWorkspace?.kind;
    if (!directory.startsWith("apps/") && kind !== "backend" && kind !== "cli" && kind !== "frontend") continue;

    if (directory === "apps/iam-backend") {
      for (const [role, prefix] of Object.entries(backendPrefixes)) {
        const envFile = `${directory}/src/surfaces/${role}/env.ts`;
        checkBackend(role, envFile, prefix);
        checkEnvExample(root, `${directory}/env/${role}/.env.example`, prefix, ["NODE_ENV"], add);
      }
      continue;
    }
    const config = appEnvConfigs.get(directory);
    if (!config) {
      add(manifestPath, 1, "application workspace is missing an env prefix registration");
      continue;
    }
    const allowedKeys = config.allowedKeys ?? (config.kind === "frontend" ? ["PORT"] : ["NODE_ENV"]);
    if (config.kind === "backend") {
      const envFile = `${directory}/${config.envFile ?? "src/env.ts"}`;
      checkBackend(directory.slice("apps/".length), envFile, config.prefix);
    } else {
      checkFrontendEnvReads(root, `${directory}/src`, config.prefix, add);
      checkFrontendDockerfile(root, `${directory}/Dockerfile`, config.prefix, add);
    }
    checkEnvExample(root, `${directory}/.env.example`, config.prefix, allowedKeys, add);
  }
  checkEntrypointContracts(schemas, add);
  checkInitialSecrets(root, add);
  checkComposeCommands(root, add);
  checkToolchainVersions(root, add);
  return violations;
}

type Report = (file: string, line: number, message: string) => void;

function checkRawEnvSchema(root: string, file: string, prefix: string, keys: Map<string, number>, add: Report) {
  const fullPath = join(root, file);
  if (!existsSync(fullPath)) return add(file, 1, "env schema file was not found");
  const source = ts.createSourceFile(file, readFileSync(fullPath, "utf8"), ts.ScriptTarget.Latest, true);

  const localObjects = new Map<string, ts.ObjectLiteralExpression>();
  for (const stmt of source.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer && ts.isObjectLiteralExpression(decl.initializer)) {
        localObjects.set(decl.name.text, decl.initializer);
      }
    }
  }

  const shapes = new Set<ts.ObjectLiteralExpression>();
  const collectShape = (expr: ts.Expression | undefined) => {
    if (!expr) return;
    if (ts.isIdentifier(expr)) return collectShape(localObjects.get(expr.text));
    if (!ts.isObjectLiteralExpression(expr) || shapes.has(expr)) return;
    shapes.add(expr);
    for (const prop of expr.properties) {
      if (ts.isSpreadAssignment(prop)) collectShape(prop.expression);
    }
  };
  const collectSchema = (expr: ts.Expression | undefined) => {
    if (!expr || !ts.isCallExpression(expr) || !ts.isPropertyAccessExpression(expr.expression)) return;
    const method = expr.expression.name.text;
    const receiver = expr.expression.expression;
    if ((method === "object" && ts.isIdentifier(receiver) && receiver.text === "z") || method === "extend") {
      collectShape(expr.arguments[0]);
    }
    collectSchema(receiver);
  };

  visit(source, (node) => {
    if (
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) &&
      node.name.text.endsWith("_FILE")
    ) {
      add(file, lineOf(source, node.name), `${node.name.text} must be handled by the entrypoint, outside env.ts`);
    }
    if (
      file.startsWith("apps/iam-backend/") &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "httpUrl" &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "z"
    ) {
      add(file, lineOf(source, node), "Use httpUrlString() or optionalHttpUrlString() for local and internal hosts.");
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      /^Raw[A-Za-z]*EnvSchema$/u.test(node.name.text)
    ) {
      collectSchema(node.initializer);
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "parse") {
      collectSchema(node.arguments[0]);
    }
  });

  if (shapes.size === 0) return add(file, 1, "Raw env schema was not found");
  for (const shape of shapes) {
    for (const prop of shape.properties) {
      if (ts.isSpreadAssignment(prop) || !prop.name) continue;
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : undefined;
      const line = lineOf(source, prop.name);
      if (!key) {
        add(file, line, "RawEnvSchema keys must be statically known");
        continue;
      }
      keys.set(key, line);
      if (key !== "NODE_ENV" && !key.startsWith(prefix)) add(file, line, `${key} must use ${prefix} in RawEnvSchema`);
      if (singleFieldKey.test(key)) checkSingleField(file, line, key, add);
    }
  }
}

function checkSingleField(file: string, line: number, key: string, add: Report) {
  if (!key.startsWith("IAM_") || key.endsWith("_FILE") || STRUCTURAL_FILE_VARS.has(`${key}_FILE`)) {
    add(file, line, `${key} cannot be loaded by the generic IAM_*_FILE handler`);
  }
}

function checkInitialSecrets(root: string, add: Report) {
  const file = join(root, initialSecretsFile);
  if (!existsSync(file)) return add(initialSecretsFile, 1, "initialization source was not found");
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  visit(source, (node) => {
    if (!ts.isStringLiteralLike(node) || !node.text.startsWith("IAM_INITIAL_")) return;
    names.add(node.text);
    checkSingleField(initialSecretsFile, lineOf(source, node), node.text, add);
  });
  if (names.size !== 7) add(initialSecretsFile, 1, `expected 7 IAM_INITIAL_* secrets, found ${names.size}`);
}

function checkEntrypointContracts(schemas: Map<string, RoleSchema>, add: Report) {
  const definitions = new Map(Object.entries(ENTRY_DEFINITIONS));
  const contracts = Object.values(STRUCTURAL_CONTRACTS);
  const roles = new Set([
    ...schemas.keys(),
    ...definitions.keys(),
    ...Object.keys(entrypointRoles),
    ...contracts.flatMap((c) => c.roles),
  ]);
  if (roles.size !== 7) add(entrypointFile, 1, "expected exactly seven entrypoint roles");
  for (const role of roles) {
    const definition = definitions.get(role);
    const schema = schemas.get(role);
    const audit = entrypointRoles[role];
    if (!definition || !schema || !audit) {
      add(entrypointFile, 1, `${role} must be registered in ENTRY_DEFINITIONS, entrypoint-audit and env schemas`);
      continue;
    }
    const { prefix, keys, file } = schema;
    if (definition.envPrefix !== prefix) add(entrypointFile, 1, `${role} must use ${prefix}`);
    if (definition.redis !== keys.has(`${prefix}REDIS_URL`))
      add(file, 1, `${role} Redis flag disagrees with RawEnvSchema`);
    const entry = role === "gateway" ? "apps/gateway/src/main.ts" : `apps/iam-backend/src/entry/${role}.ts`;
    const bundle = role === "gateway" ? audit.entry.slice("apps/gateway/".length) : `dist/${bundleFile(role)}`;
    if (audit.entry !== entry || definition.bundle !== bundle) {
      add(entrypointFile, 1, `${role} must match entrypoint-audit (${entry} -> ${bundle})`);
    }

    const targets = new Set<string>();
    const requireKey = (key: string) => {
      if (!keys.has(key)) add(file, 1, `${key} required by ${role} entrypoint is missing from RawEnvSchema`);
    };
    if (role === "ops") requireKey(ENTRY_DEFINITIONS.ops.migrationsFolderEnv);
    for (const contract of contracts) {
      if (!contract.roles.includes(role)) continue;
      const target = "targetEnv" in contract ? contract.targetEnv : prefix + contract.targetEnvSuffix;
      targets.add(target);
      requireKey(target);
      if ("companionSchemaEnvSuffixes" in contract) {
        for (const suffix of contract.companionSchemaEnvSuffixes) requireKey(prefix + suffix);
      } else {
        for (const companion of contract.companionSchemaEnvs) requireKey(companion);
      }
    }
    for (const [key, line] of keys) {
      if (compositeKey.test(key) && !targets.has(key)) add(file, line, `${key} is not covered by STRUCTURAL_CONTRACTS`);
    }
  }
}

const appComposeFiles = [
  "docker/compose.dev.yaml",
  "docker/compose.prod.apps.yaml",
  "e2e/system/docker-compose.e2e.yml",
];
const opsComposeFile = "docker/compose.prod.ops.yaml";

function checkComposeCommands(root: string, add: Report) {
  type ComposeService = { image?: string; build?: { dockerfile?: string }; command?: unknown; entrypoint?: unknown };
  for (const file of [...appComposeFiles, opsComposeFile]) {
    const path = join(root, file);
    if (!existsSync(path)) {
      add(file, 1, "required Compose file was not found");
      continue;
    }
    const text = readFileSync(path, "utf8");
    const { services } = Bun.YAML.parse(text) as { services: Record<string, ComposeService> };
    const single = (arg: unknown, expected: string) => Array.isArray(arg) && arg.length === 1 && arg[0] === expected;
    if (file === opsComposeFile) {
      if (!single(services.ops?.entrypoint, "/opt/shgas-iam/ops") || !single(services.ops?.command, "--help")) {
        add(file, 1, "ops must use /opt/shgas-iam/ops with --help as its default command");
      }
      continue;
    }
    const required = new Set(Object.keys(backendPrefixes).filter((role) => role !== "ops"));
    for (const [name, service] of Object.entries(services)) {
      const role = name.split("-")[0] ?? "";
      const backend =
        service.build?.dockerfile === "apps/iam-backend/Dockerfile" || service.image?.includes("-backend:");
      if (!backend && !/^(?:auth|sso|admin|integration)-api\b|^worker\b/u.test(name)) continue;
      required.delete(role);
      if (!Object.hasOwn(ENTRY_DEFINITIONS, role) || !single(service.command, role)) {
        const line = text.split("\n").findIndex((value) => value.trimStart().startsWith(`${name}:`)) + 1;
        add(file, line || 1, `${name} must use the canonical entrypoint command ["${role}"]`);
      }
    }
    for (const role of required) add(file, 1, `missing Compose service for ${role}`);
  }
}

const toolchain = { node: "24.22.3", bun: "1.4.5", pnpm: "12.26.0", nginx: "1.31.9" };
type Tool = keyof typeof toolchain;

function checkToolchainVersions(root: string, add: Report) {
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  function check(file: string, line: number, tool: Tool, version: string | undefined) {
    if (version !== toolchain[tool]) {
      add(file, line, `expected ${tool} ${toolchain[tool]}, found ${version ?? "no pin"}`);
    }
  }
  const backend = "apps/iam-backend/package.json";
  const rootPackage = JSON.parse(read("package.json"));
  const backendPackage = JSON.parse(read(backend));
  const runtime = backendPackage.devEngines?.runtime;
  check("package.json", 1, "pnpm", /^pnpm@([^+]+)/u.exec(rootPackage.packageManager)?.[1]);
  check("package.json", 1, "bun", rootPackage.devDependencies?.["@types/bun"]);
  check(backend, 1, "bun", backendPackage.devDependencies?.["@types/bun"]);
  check(backend, 1, "bun", runtime?.name === "bun" ? runtime.version : undefined);
  const node = rootPackage.engines?.node;
  if (node !== toolchain.node && node !== `${toolchain.node.split(".")[0]}.x`) {
    add("package.json", 1, `engines.node must match Node ${toolchain.node}`);
  }

  const files = new Map<string, Tool[]>([
    [".github/actions/setup-workspace/action.yml", ["node", "bun"]],
    [".github/workflows/ci.yml", ["node", "bun"]],
    ["Dockerfile.deps", ["node", "bun", "pnpm"]],
    [".gitea/workflows/ci.yaml", ["bun"]],
    ["docker/compose.dev.yaml", ["node", "bun", "nginx"]],
    ["docker/compose.prod.apps.yaml", ["node", "bun", "nginx"]],
    ["e2e/system/docker-compose.e2e.yml", ["bun"]],
    ["e2e/system/docker-compose.e2e.gha-cache.yml", ["node", "bun", "nginx"]],
  ]);
  for (const path of globSync(["apps/*/Dockerfile", "e2e/system/docker-compose.e2e*.yml"], { cwd: root })) {
    const file = path.split(sep).join("/");
    if (file.endsWith("/Dockerfile")) {
      files.set(file, ["node", "pnpm", /apps\/(?:admin|sso)\//u.test(file) ? "nginx" : "bun"]);
    } else if (!files.has(file)) files.set(file, []);
  }

  for (const [file, required] of files) {
    if (!existsSync(join(root, file))) {
      add(file, 1, "required toolchain file was not found");
      continue;
    }
    const found = new Set<Tool>();
    read(file)
      .split("\n")
      .forEach((line, i) => {
        if (line.trimStart().startsWith("#")) return;
        // Check both ends of build-context translations, including internal upstream-bun-alpine images.
        const pins = /\b(node|bun|pnpm|nginx)(?:(?:-alpine)?:|@(?=\d)|[-_]version\s*[:=]\s*["']?)([\w.]+)/giu;
        for (const match of line.matchAll(pins)) {
          const tool = match[1]?.toLowerCase() as Tool;
          found.add(tool);
          check(file, i + 1, tool, match[2]);
        }
      });
    for (const tool of required) if (!found.has(tool)) check(file, 1, tool, undefined);
  }
}

function checkBackendProcessEnvBoundary(root: string, envFile: string, add: Report) {
  for (const file of listTsFiles(root, dirname(envFile))) {
    if (file === envFile || file.includes("/__tests__/")) continue;
    const source = ts.createSourceFile(file, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest, true);
    visit(source, (node) => {
      if (isProcessEnv(node)) {
        add(file, lineOf(source, node), `backend process.env reads must stay inside ${envFile}`);
      }
    });
  }
}

function checkFrontendEnvReads(root: string, srcDir: string, prefix: string, add: Report) {
  const boundaryFile = `${srcDir}/constants/config.ts`;
  for (const file of listTsFiles(root, srcDir)) {
    const source = ts.createSourceFile(file, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest, true);
    visit(source, (node) => {
      if (isProcessEnv(node)) {
        add(file, lineOf(source, node), "frontend source must read Vite env instead of process.env");
        return;
      }
      if (!isViteEnv(node)) return;
      const parent = node.parent;
      const key = isMemberAccess(parent) && parent.expression === node ? memberKey(parent) : undefined;
      if (key && viteBuiltInEnvKeys.has(key)) return;
      const line = lineOf(source, node);
      if (!key) add(file, line, "frontend Vite env reads must name a static property");
      else if (file !== boundaryFile) add(file, line, "frontend build env reads must stay inside constants/config.ts");
      else if (!key.startsWith(prefix)) add(file, line, `${key} must use ${prefix}`);
    });
  }
}

function checkEnvExample(root: string, file: string, prefix: string, allowedKeys: readonly string[], add: Report) {
  const fullPath = join(root, file);
  if (!existsSync(fullPath)) return add(file, 1, "required env guard file was not found");
  readFileSync(fullPath, "utf8")
    .split("\n")
    .forEach((line, index) => {
      const key = /^\s*(?:#\s*)?(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/u.exec(line)?.[1];
      if (key && !allowedKeys.includes(key) && !key.startsWith(prefix))
        add(file, index + 1, `${key} must use ${prefix}`);
    });
}

function checkFrontendDockerfile(root: string, file: string, prefix: string, add: Report) {
  const fullPath = join(root, file);
  if (!existsSync(fullPath)) return add(file, 1, "required env guard file was not found");
  const text = readFileSync(fullPath, "utf8");
  for (const match of text.matchAll(/\bIAM_[A-Z0-9_]+\b/gu)) {
    if (!match[0].startsWith(prefix)) {
      add(file, text.slice(0, match.index).split("\n").length, `${match[0]} must use ${prefix}`);
    }
  }
}

type MemberAccess = ts.PropertyAccessExpression | ts.ElementAccessExpression;
const isMemberAccess = (node: ts.Node): node is MemberAccess =>
  ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
const memberKey = (node: MemberAccess) =>
  ts.isPropertyAccessExpression(node)
    ? node.name.text
    : ts.isStringLiteralLike(node.argumentExpression)
      ? node.argumentExpression.text
      : undefined;
const isProcessEnv = (node: ts.Node | undefined) =>
  Boolean(
    node &&
      isMemberAccess(node) &&
      memberKey(node) === "env" &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "process",
  );
const isViteEnv = (node: ts.Node): node is MemberAccess =>
  isMemberAccess(node) &&
  memberKey(node) === "env" &&
  ts.isMetaProperty(node.expression) &&
  node.expression.keywordToken === ts.SyntaxKind.ImportKeyword;
const lineOf = (sf: ts.SourceFile, node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

function visit(node: ts.Node, callback: (node: ts.Node) => void) {
  callback(node);
  ts.forEachChild(node, (child) => visit(child, callback));
}

function listTsFiles(root: string, dir: string): string[] {
  const abs = join(root, dir);
  if (!existsSync(abs)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const rel = relative(root, join(abs, entry.name)).split(sep).join("/");
    if (entry.isDirectory()) files.push(...listTsFiles(root, rel));
    else if (/\.(?:ts|tsx|mts)$/u.test(entry.name) && !/\.d\.m?ts$/u.test(entry.name)) files.push(rel);
  }
  return files;
}

if (import.meta.main) {
  const violations = analyzeRepositoryEnvNames(process.argv[2] ?? join(import.meta.dirname, ".."));
  if (violations.length > 0) {
    console.error("Env name guard failed:");
    for (const { file, line, message } of violations) console.error(`- ${file}:${line} ${message}`);
    process.exitCode = 1;
  } else {
    console.log("Env name guard passed.");
  }
}
