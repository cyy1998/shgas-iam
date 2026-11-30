import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import ts from "typescript";
import { collectWorkspaceGraph } from "./workspace-graph.ts";

export type EnvNameViolation = Readonly<{ file: string; line: number; message: string }>;

const backendPrefixes = new Map([
  ["apps/auth-api", "IAM_AUTH_API_"],
  ["apps/sso-api", "IAM_SSO_API_"],
  ["apps/integration-api", "IAM_INTEGRATION_API_"],
  ["apps/admin-api", "IAM_ADMIN_API_"],
  ["apps/worker", "IAM_WORKER_"],
  ["apps/ops", "IAM_OPS_"],
  ["apps/gateway", "IAM_GATEWAY_"],
]);

const frontendPrefixes = new Map([
  ["apps/admin", "IAM_ADMIN_WEB_"],
  ["apps/sso", "IAM_SSO_WEB_"],
]);

const envExampleAllowedKeys = new Map<string, readonly string[]>([
  ["apps/auth-api", ["NODE_ENV"]],
  ["apps/sso-api", ["NODE_ENV"]],
  ["apps/integration-api", ["NODE_ENV"]],
  ["apps/admin-api", ["NODE_ENV"]],
  ["apps/worker", ["NODE_ENV"]],
  ["apps/ops", ["NODE_ENV"]],
  ["apps/gateway", []],
  ["apps/admin", ["PORT"]],
  ["apps/sso", ["PORT"]],
]);

const viteBuiltInEnvKeys = new Set(["BASE_URL", "MODE", "DEV", "PROD", "SSR"]);

export function analyzeRepositoryEnvNames(repoRoot: string): EnvNameViolation[] {
  const root = resolve(repoRoot);
  const violations: EnvNameViolation[] = [];
  const add = (file: string, line: number, message: string) => violations.push({ file, line, message });

  const graph = collectWorkspaceGraph(root);
  for (const file of graph.invalidManifests) add(file, 1, "invalid workspace manifest");
  for (const { directory, manifestPath, iamWorkspace } of graph.byManifestPath.values()) {
    const kind = iamWorkspace?.kind;
    if (!directory.startsWith("apps/") && kind !== "backend" && kind !== "cli" && kind !== "frontend") continue;

    const backendPrefix = backendPrefixes.get(directory);
    const frontendPrefix = frontendPrefixes.get(directory);
    const prefix = backendPrefix ?? frontendPrefix;
    const allowedKeys = envExampleAllowedKeys.get(directory);
    if (!prefix) add(manifestPath, 1, "application workspace is missing an env prefix registration");
    if (!allowedKeys) add(manifestPath, 1, "application workspace is missing a .env.example registration");

    if (backendPrefix) {
      const envFile = `${directory}/src/env.ts`;
      checkRawEnvSchema(root, envFile, backendPrefix, add);
      checkBackendProcessEnvBoundary(root, envFile, add);
    }
    if (frontendPrefix) {
      checkFrontendEnvReads(root, `${directory}/src`, frontendPrefix, add);
      checkFrontendDockerfile(root, `${directory}/Dockerfile`, frontendPrefix, add);
    }
    if (prefix && allowedKeys) checkEnvExample(root, `${directory}/.env.example`, prefix, allowedKeys, add);
  }
  return violations;
}

type Report = (file: string, line: number, message: string) => void;

function checkRawEnvSchema(root: string, file: string, prefix: string, add: Report) {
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
      if (!key) add(file, lineOf(source, prop.name), "RawEnvSchema keys must be statically known");
      else if (key !== "NODE_ENV" && !key.startsWith(prefix)) {
        add(file, lineOf(source, prop.name), `${key} must use ${prefix} in RawEnvSchema`);
      }
    }
  }
}

function checkBackendProcessEnvBoundary(root: string, envFile: string, add: Report) {
  for (const file of listTsFiles(root, dirname(envFile))) {
    if (file === envFile || file.includes("/__tests__/")) continue;
    const source = ts.createSourceFile(file, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest, true);
    visit(source, (node) => {
      if (
        (isMemberAccess(node) && isProcessEnv(node.expression)) ||
        (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && isProcessEnv(node.initializer))
      ) {
        add(file, lineOf(source, node), "backend process.env reads must stay inside src/env.ts");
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
