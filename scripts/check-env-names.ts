import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import ts from "typescript";
import { collectWorkspaceGraph } from "./workspace-graph.ts";

type Violation = {
  file: string;
  line: number;
  message: string;
};

type Analysis = {
  repoRoot: string;
  add: (file: string, line: number, message: string) => void;
};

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

const envExampleAllowedKeys = new Map([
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

export function analyzeRepositoryEnvNames(repoRoot: string): Violation[] {
  const violations: Violation[] = [];
  const analysis: Analysis = {
    repoRoot: resolve(repoRoot),
    add: (file, line, message) => violations.push({ file, line, message }),
  };

  const graph = collectWorkspaceGraph(analysis.repoRoot);
  for (const file of graph.invalidManifests) analysis.add(file, 1, "invalid workspace manifest");
  for (const { directory, manifestPath, iamWorkspace } of graph.byManifestPath.values()) {
    const kind = iamWorkspace?.kind;
    if (!directory.startsWith("apps/") && kind !== "backend" && kind !== "cli" && kind !== "frontend") continue;

    const backendPrefix = backendPrefixes.get(directory);
    const frontendPrefix = frontendPrefixes.get(directory);
    const prefix = backendPrefix ?? frontendPrefix;
    if (prefix === undefined)
      analysis.add(manifestPath, 1, "application workspace is missing an env prefix registration");
    const allowedKeys = envExampleAllowedKeys.get(directory);
    if (allowedKeys === undefined)
      analysis.add(manifestPath, 1, "application workspace is missing a .env.example registration");

    if (backendPrefix !== undefined) {
      const envFile = join(directory, "src/env.ts");
      checkRawEnvSchema(analysis, envFile, backendPrefix);
      checkBackendProcessEnvBoundary(analysis, envFile);
    }
    if (frontendPrefix !== undefined) {
      checkFrontendEnvReads(analysis, join(directory, "src"), frontendPrefix);
      checkFrontendDockerfile(analysis, join(directory, "Dockerfile"), frontendPrefix);
    }
    if (prefix !== undefined && allowedKeys !== undefined) {
      checkEnvExample(analysis, join(directory, ".env.example"), prefix, allowedKeys);
    }
  }
  return violations;
}

function checkRawEnvSchema({ repoRoot, add }: Analysis, file: string, prefix: string): void {
  const path = join(repoRoot, file);
  const program = createSourceProgram([path]);
  const source = program.getSourceFile(path);
  if (!source) {
    add(file, 1, "env schema file was not found");
    return;
  }
  const checker = program.getTypeChecker();
  const shapes = new Set<ts.ObjectLiteralExpression>();
  const schemas = new Set<ts.Expression>();
  const shapeExpressions = new Set<ts.Expression>();
  const calls: ts.CallExpression[] = [];
  const parserParameters = new Map<ts.Node, Set<number>>();

  visit(source, (node) => {
    if (isMemberAccess(node) && isEnvironmentSource(node.expression, checker) && !isWriteOnlyAccess(node)) {
      checkKey(memberKey(node), node, "environment input");
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      isEnvironmentSource(node.initializer, checker)
    ) {
      checkEnvironmentBinding(node.name);
    }
    if (
      ts.isParameter(node) &&
      ts.isObjectBindingPattern(node.name) &&
      (isProcessEnvType(node.type) || isEnvironmentSource(node.initializer, checker))
    ) {
      checkEnvironmentBinding(node.name);
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      /^Raw[A-Za-z]*EnvSchema$/.test(node.name.text)
    ) {
      collectSchema(node.initializer);
    }
    if (!ts.isCallExpression(node)) return;
    calls.push(node);
    const callee = unwrapExpression(node.expression);
    if (!isMemberAccess(callee)) return;
    const method = memberKey(callee);
    if ((method !== "parse" && method !== "safeParse") || !isEnvironmentSource(node.arguments[0], checker)) {
      return;
    }

    const receiver = unwrapExpression(callee.expression);
    const declaration = ts.isIdentifier(receiver) && checker.getSymbolAtLocation(receiver)?.valueDeclaration;
    if (declaration && ts.isParameter(declaration)) {
      const parser = declaration.parent;
      const indexes = parserParameters.get(parser) ?? new Set<number>();
      indexes.add(parser.parameters.indexOf(declaration));
      parserParameters.set(parser, indexes);
    } else {
      collectSchema(receiver);
    }
  });

  // Follow same-file helpers that parse a ProcessEnv through one of their schema parameters.
  for (const call of calls) {
    const callee = unwrapExpression(call.expression);
    if (!ts.isIdentifier(callee)) continue;
    const parser = initializerOf(callee, checker) ?? checker.getSymbolAtLocation(callee)?.valueDeclaration;
    if (!parser) continue;
    for (const index of parserParameters.get(parser) ?? []) collectSchema(call.arguments[index]);
  }

  if (shapes.size === 0) add(file, 1, "Raw env schema was not found");
  for (const shape of shapes) {
    for (const property of shape.properties) {
      const name = property.name;
      if (!name) continue;
      const key = staticPropertyName(name, checker);
      if (key === undefined) add(file, sourceLine(source, name), "RawEnvSchema keys must be statically known");
      else checkKey(key, name, "RawEnvSchema");
    }
  }

  function checkKey(key: string | undefined, node: ts.Node, context: string): void {
    if (key !== undefined && key !== "NODE_ENV" && !key.startsWith(prefix)) {
      add(file, sourceLine(node.getSourceFile(), node), `${key} must use ${prefix} in ${context}`);
    }
  }

  function checkEnvironmentBinding(name: ts.ObjectBindingPattern): void {
    for (const element of name.elements) {
      if (element.dotDotDotToken) continue;
      const key = element.propertyName ?? element.name;
      if (ts.isObjectBindingPattern(key) || ts.isArrayBindingPattern(key)) continue;
      checkKey(staticPropertyName(key, checker), key, "environment input");
    }
  }

  function collectSchema(expression: ts.Expression | undefined): void {
    if (!expression) return;
    const node = unwrapExpression(expression);
    if (schemas.has(node)) return;
    schemas.add(node);
    if (ts.isIdentifier(node)) collectSchema(initializerOf(node, checker));
    if (!ts.isCallExpression(node) || !isMemberAccess(node.expression)) return;
    const receiver = unwrapExpression(node.expression.expression);
    const method = memberKey(node.expression);
    if (method === "object" && ts.isIdentifier(receiver) && receiver.text === "z") collectShape(node.arguments[0]);
    if (method === "extend") collectShape(node.arguments[0]);
    collectSchema(receiver);
  }

  function collectShape(expression: ts.Expression | undefined): void {
    if (!expression) return;
    const node = unwrapExpression(expression);
    if (shapeExpressions.has(node)) return;
    shapeExpressions.add(node);
    if (ts.isIdentifier(node)) collectShape(initializerOf(node, checker));
    if (!ts.isObjectLiteralExpression(node)) return;
    shapes.add(node);
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) collectShape(property.expression);
    }
  }
}

function isEnvironmentSource(
  expression: ts.Expression | undefined,
  checker: ts.TypeChecker,
  includeProcessEnvParameters = true,
): boolean {
  const seen = new Set<ts.Expression>();
  while (expression && !seen.has(expression)) {
    seen.add(expression);
    const node = unwrapExpression(expression);
    if (isProcessEnv(node)) return true;
    if (!ts.isIdentifier(node)) break;
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (declaration && ts.isParameter(declaration)) {
      if (includeProcessEnvParameters && isProcessEnvType(declaration.type)) return true;
      expression = declaration.initializer;
    } else {
      expression = initializerOf(node, checker);
    }
  }
  return false;
}

function isProcessEnvType(type: ts.TypeNode | undefined): boolean {
  return (
    type !== undefined &&
    ts.isTypeReferenceNode(type) &&
    ts.isQualifiedName(type.typeName) &&
    ts.isIdentifier(type.typeName.left) &&
    type.typeName.left.text === "NodeJS" &&
    type.typeName.right.text === "ProcessEnv"
  );
}

function isExpressionWrapper(node: ts.Node) {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)
  );
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  while (isExpressionWrapper(node)) node = node.expression;
  return node;
}

type MemberAccess = ts.PropertyAccessExpression | ts.ElementAccessExpression;

function isMemberAccess(node: ts.Node): node is MemberAccess {
  return ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
}

function memberKey(node: MemberAccess): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  const key = unwrapExpression(node.argumentExpression);
  return ts.isStringLiteralLike(key) ? key.text : undefined;
}

function isProcessEnv(expression: ts.Expression | undefined): boolean {
  if (!expression) return false;
  const node = unwrapExpression(expression);
  if (!isMemberAccess(node) || memberKey(node) !== "env") return false;
  const receiver = unwrapExpression(node.expression);
  if (ts.isIdentifier(receiver)) return receiver.text === "process";
  if (!isMemberAccess(receiver) || memberKey(receiver) !== "process") return false;
  const global = unwrapExpression(receiver.expression);
  return ts.isIdentifier(global) && global.text === "globalThis";
}

function isViteEnv(node: ts.Node): node is MemberAccess {
  if (!isMemberAccess(node) || memberKey(node) !== "env") return false;
  const receiver = unwrapExpression(node.expression);
  return ts.isMetaProperty(receiver) && receiver.keywordToken === ts.SyntaxKind.ImportKeyword;
}

function outermostExpression(expression: ts.Expression): ts.Expression {
  while (isExpressionWrapper(expression.parent) && expression.parent.expression === expression) {
    expression = expression.parent;
  }
  return expression;
}

function isWriteOnlyAccess(node: MemberAccess): boolean {
  const expression = outermostExpression(node);
  const parent = expression.parent;
  return (
    ts.isBinaryExpression(parent) &&
    parent.left === expression &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
  );
}

function enclosingMemberAccess(node: MemberAccess): MemberAccess | undefined {
  const expression = outermostExpression(node);
  const parent = expression.parent;
  if (isMemberAccess(parent) && parent.expression === expression) return parent;
}

function initializerOf(node: ts.Identifier, checker: ts.TypeChecker) {
  const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
  if (declaration && ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const) {
    return declaration.initializer;
  }
}

function staticPropertyName(node: ts.PropertyName, checker: ts.TypeChecker): string | undefined {
  if (ts.isComputedPropertyName(node)) {
    let expression: ts.Expression | undefined = node.expression;
    const seen = new Set<ts.Expression>();
    while (expression) {
      const key = unwrapExpression(expression);
      if (ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)) return key.text;
      if (!ts.isIdentifier(key) || seen.has(key)) break;
      seen.add(key);
      expression = initializerOf(key, checker);
    }
  }
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
}

function visit(node: ts.Node, callback: (node: ts.Node) => void): void {
  callback(node);
  ts.forEachChild(node, (child) => visit(child, callback));
}

function sourceLine(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function checkBackendProcessEnvBoundary({ repoRoot, add }: Analysis, envFile: string): void {
  const files = listTypeScriptFiles(repoRoot, dirname(envFile)).filter(
    (file) => file !== envFile && !file.includes("/__tests__/"),
  );
  const program = createSourceProgram(files.map((file) => join(repoRoot, file)));
  const checker = program.getTypeChecker();
  const isProcessEnvSource = (expression: ts.Expression | undefined) => isEnvironmentSource(expression, checker, false);
  for (const file of files) {
    const source = program.getSourceFile(join(repoRoot, file));
    if (!source) continue;
    visit(source, (node) => {
      if (
        (isMemberAccess(node) && isProcessEnvSource(node.expression)) ||
        ((ts.isVariableDeclaration(node) || ts.isParameter(node)) &&
          (ts.isObjectBindingPattern(node.name) || ts.isArrayBindingPattern(node.name)) &&
          isProcessEnvSource(node.initializer)) ||
        (ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          (ts.isObjectLiteralExpression(unwrapExpression(node.left)) ||
            ts.isArrayLiteralExpression(unwrapExpression(node.left))) &&
          isProcessEnvSource(node.right))
      ) {
        add(file, sourceLine(source, node), "backend process.env reads must stay inside src/env.ts");
      }
    });
  }
}

function createSourceProgram(files: string[]) {
  return ts.createProgram(files, {
    noResolve: true,
    noLib: true,
    types: [],
    moduleDetection: ts.ModuleDetectionKind.Force,
  });
}

function checkEnvExample(analysis: Analysis, file: string, prefix: string, allowedKeys: readonly string[]): void {
  const text = readRequiredFile(analysis, file);
  text?.split("\n").forEach((line, index) => {
    const key = line.match(/^\s*(?:#\s*)?(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/)?.[1];
    if (key !== undefined && !allowedKeys.includes(key) && !key.startsWith(prefix)) {
      analysis.add(file, index + 1, `${key} must use ${prefix}`);
    }
  });
}

function checkFrontendEnvReads({ repoRoot, add }: Analysis, srcDir: string, prefix: string): void {
  const boundaryFile = join(srcDir, "constants/config.ts");
  for (const file of listTypeScriptFiles(repoRoot, srcDir)) {
    const source = ts.createSourceFile(file, readFileSync(join(repoRoot, file), "utf8"), ts.ScriptTarget.Latest, true);
    visit(source, (node) => {
      if (isMemberAccess(node) && isProcessEnv(node)) {
        add(file, sourceLine(source, node), "frontend source must read Vite env instead of process.env");
        return;
      }
      if (!isViteEnv(node)) return;

      const access = enclosingMemberAccess(node);
      const key = access && memberKey(access);
      if (key !== undefined && viteBuiltInEnvKeys.has(key)) return;

      const line = sourceLine(source, node);
      if (key === undefined) {
        add(file, line, "frontend Vite env reads must name a static property");
      } else if (file !== boundaryFile) {
        add(file, line, "frontend build env reads must stay inside constants/config.ts");
      } else if (!key.startsWith(prefix)) {
        add(file, line, `${key} must use ${prefix}`);
      }
    });
  }
}

function checkFrontendDockerfile(analysis: Analysis, file: string, prefix: string): void {
  const text = readRequiredFile(analysis, file);
  if (text === undefined) return;
  for (const match of text.matchAll(/\bIAM_[A-Z0-9_]+\b/g)) {
    if (!match[0].startsWith(prefix)) {
      analysis.add(file, lineNumber(text, match.index), `${match[0]} must use ${prefix}`);
    }
  }
}

function readRequiredFile({ repoRoot, add }: Analysis, file: string): string | undefined {
  const path = join(repoRoot, file);
  if (existsSync(path)) return readFileSync(path, "utf8");
  add(file, 1, "required env guard file was not found");
}

function listTypeScriptFiles(repoRoot: string, dir: string): string[] {
  const absoluteDir = join(repoRoot, dir);
  if (!existsSync(absoluteDir)) return [];

  const result: string[] = [];
  for (const entry of readdirSync(absoluteDir)) {
    if (entry === "node_modules" || entry === "dist") continue;

    const absolutePath = join(absoluteDir, entry);
    const relativePath = relative(repoRoot, absolutePath);
    const stat = statSync(absolutePath);

    if (stat.isDirectory()) {
      result.push(...listTypeScriptFiles(repoRoot, relativePath));
    } else if (/\.(?:[cm]?ts|tsx)$/u.test(entry) && !/\.d\.[cm]?ts$/u.test(entry)) {
      result.push(relativePath);
    }
  }

  return result;
}

function lineNumber(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

if (import.meta.main) {
  const repoRoot = process.argv[2] ?? join(import.meta.dirname, "..");
  const violations = analyzeRepositoryEnvNames(repoRoot);
  if (violations.length > 0) {
    console.error("Env name guard failed:");
    for (const { file, line, message } of violations) {
      console.error(`- ${file}:${line} ${message}`);
    }
    process.exitCode = 1;
  } else {
    console.log("Env name guard passed.");
  }
}
