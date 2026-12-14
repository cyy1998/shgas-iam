import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import ts from "typescript";
import type { WorkspaceNode } from "./workspace-graph.ts";

export type ArchitectureViolation = Readonly<{
  ruleId: string;
  file: string;
  line: number;
  message: string;
}>;

export type Report = (ruleId: string, file: string, line: number, message: string) => void;

export type DependencyDecl =
  | ts.ImportDeclaration
  | ts.ExportDeclaration
  | ts.ImportEqualsDeclaration
  | ts.ImportTypeNode
  | ts.CallExpression;
export type IndexedFile = Readonly<{
  file: string;
  sourceFile: ts.SourceFile;
  dependencies: readonly {
    declaration: DependencyDecl;
    moduleSpecifier: string;
    line: number;
    resolved: string | undefined;
    targetFile: string | undefined;
  }[];
}>;
type PathAlias = Readonly<{ prefix: string; target: string; exact: boolean }>;
type SelfPackageExport = Readonly<{ prefix: string; suffix: string; targets: readonly string[]; exact: boolean }>;
type ResolveModules = (file: string, specifier: string) => readonly string[];
const excludedDirs = new Set([
  "__mocks__",
  "__tests__",
  ".turbo",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "test",
  "test-integration",
  "testing",
  "tests",
]);
const sourceFilePattern = /\.[cm]?[jt]sx?$/u;
const testFilePattern = /\.(?:spec|test)\.[cm]?[jt]sx?$/u;
const sourceExtensions = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
const sourceExtensionSubstitutions: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx", ".d.ts"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

function readWorkspacePathAliases(repoRoot: string, workspace: WorkspaceNode): PathAlias[] {
  const configPath = join(repoRoot, workspace.directory, "tsconfig.json");
  if (!existsSync(configPath)) return [];
  const paths = ts.parseConfigFileTextToJson(configPath, readFileSync(configPath, "utf8")).config?.compilerOptions
    ?.paths as Record<string, unknown> | undefined;
  if (!paths || typeof paths !== "object") return [];
  return Object.entries(paths).flatMap(([pattern, targets]) => {
    const target = Array.isArray(targets) && typeof targets[0] === "string" ? targets[0] : undefined;
    if (!target) return [];
    const exact = !pattern.endsWith("*");
    return [{ prefix: exact ? pattern : pattern.slice(0, -1), target: target.replace(/\*$/u, ""), exact }];
  });
}

function resolveAliasTarget(workspace: WorkspaceNode, specifier: string, aliases: readonly PathAlias[]) {
  for (const { prefix, target, exact } of aliases) {
    if (exact ? specifier === prefix : specifier.startsWith(prefix)) {
      return posix.join(workspace.directory, `${target}${exact ? "" : specifier.slice(prefix.length)}`);
    }
  }
}

function exportTargets(entry: unknown): string[] {
  if (typeof entry === "string") return [entry];
  if (!entry || typeof entry !== "object") return [];
  return Object.values(entry).flatMap(exportTargets);
}

function readWorkspaceSelfExports(workspace: WorkspaceNode): SelfPackageExport[] {
  const packageName = workspace.name;
  if (!packageName) return [];
  const manifest = JSON.parse(workspace.manifestText) as { exports?: unknown };
  const exportsField = manifest.exports;
  const entries = exportsField && typeof exportsField === "object" ? Object.entries(exportsField) : [];
  if (!entries.some(([key]) => key.startsWith("."))) {
    return [{ prefix: packageName, suffix: "", targets: exportTargets(exportsField), exact: true }];
  }
  return entries
    .map<SelfPackageExport>(([subpath, value]) => {
      const targets = exportTargets(value);
      const fullSpec = subpath === "." ? packageName : `${packageName}${subpath.replace(/^\.\//u, "/")}`;
      const starIndex = fullSpec.indexOf("*");
      if (starIndex === -1) return { prefix: fullSpec, suffix: "", targets, exact: true };
      return { prefix: fullSpec.slice(0, starIndex), suffix: fullSpec.slice(starIndex + 1), targets, exact: false };
    })
    .sort(
      (a, b) =>
        Number(b.exact) - Number(a.exact) || b.prefix.length - a.prefix.length || b.suffix.length - a.suffix.length,
    );
}

function resolveSelfExportTargets(
  workspace: WorkspaceNode,
  specifier: string,
  selfExports: readonly SelfPackageExport[],
) {
  for (const { prefix, suffix, targets, exact } of selfExports) {
    if (exact) {
      if (specifier === prefix) return targets.map((target) => posix.join(workspace.directory, target));
      continue;
    }
    if (
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix) &&
      specifier.length >= prefix.length + suffix.length
    ) {
      const matched = specifier.slice(prefix.length, suffix.length > 0 ? -suffix.length : undefined);
      return targets.map((target) => posix.join(workspace.directory, target.replaceAll("*", matched)));
    }
  }
  return [];
}

export function createModuleResolver(repoRoot: string, workspace: WorkspaceNode): ResolveModules {
  const aliases = readWorkspacePathAliases(repoRoot, workspace);
  const selfExports = readWorkspaceSelfExports(workspace);
  return (file, specifier) => {
    specifier = modulePath(specifier);
    const alias = resolveAliasTarget(workspace, specifier, aliases);
    if (alias) return [alias];
    if (isRelative(specifier)) return [posix.join(posix.dirname(file), specifier)];
    return [...new Set(resolveSelfExportTargets(workspace, specifier, selfExports))];
  };
}

export function loadWorkspaceSources(
  repoRoot: string,
  sourceRoot: string,
  resolveModules: ResolveModules,
): IndexedFile[] {
  const root = join(repoRoot, sourceRoot);
  if (!existsSync(root)) return [];
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareText(a.name, b.name))) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!excludedDirs.has(entry.name)) walk(fullPath);
      } else if (entry.isFile() && sourceFilePattern.test(entry.name) && !testFilePattern.test(entry.name)) {
        files.push(relative(repoRoot, fullPath).split(sep).join("/"));
      }
    }
  };
  walk(root);

  const sourceFiles = new Set(files);
  return files.map((file) => {
    const sourceFile = ts.createSourceFile(
      file,
      readFileSync(join(repoRoot, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const dependencies: { declaration: DependencyDecl; moduleSpecifier: string }[] = [];
    const visit = (node: ts.Node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        dependencies.push({ declaration: node, moduleSpecifier: node.moduleSpecifier.text });
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteralLike(node.moduleReference.expression)
      ) {
        dependencies.push({ declaration: node, moduleSpecifier: node.moduleReference.expression.text });
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteralLike(node.argument.literal)
      ) {
        dependencies.push({ declaration: node, moduleSpecifier: node.argument.literal.text });
      } else if (isModuleLoad(node)) {
        const specifier = node.arguments[0] && unwrapExpression(node.arguments[0]);
        if (specifier && ts.isStringLiteralLike(specifier)) {
          dependencies.push({ declaration: node, moduleSpecifier: specifier.text });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    const resolvedDependencies = dependencies.flatMap(({ declaration, moduleSpecifier }) => {
      const line = lineOf(sourceFile, declaration);
      const targets = resolveModules(file, moduleSpecifier);
      return (targets.length ? targets : [undefined]).map((resolved) => ({
        declaration,
        moduleSpecifier,
        line,
        resolved,
        targetFile: resolved === undefined ? undefined : resolveSourceFile(resolved, sourceFiles),
      }));
    });
    return { file, sourceFile, dependencies: resolvedDependencies };
  });
}

export function isModuleLoad(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false;
  const callee = unwrapExpression(node.expression);
  if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) {
    return true;
  }
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === "require") {
    const meta = unwrapExpression(callee.expression);
    return ts.isMetaProperty(meta) && meta.keywordToken === ts.SyntaxKind.ImportKeyword;
  }
  return false;
}

export function unwrapExpression(expression: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isTypeAssertionExpression(expression) ||
    ts.isSatisfiesExpression(expression) ||
    ts.isNonNullExpression(expression)
  ) {
    expression = expression.expression;
  }
  return expression;
}

function resolveSourceFile(target: string, sourceFiles: ReadonlySet<string>) {
  if (sourceFiles.has(target)) return target;
  const stem = stripExt(target);
  if (stem !== target) {
    const extension = target.slice(stem.length);
    const replacements = sourceExtensionSubstitutions[extension] ?? [];
    return replacements.map((suffix) => stem + suffix).find((file) => sourceFiles.has(file));
  }
  const directory = target.replace(/\/+$/u, "");
  return [target, `${directory}/index`]
    .flatMap((path) => sourceExtensions.map((extension) => path + extension))
    .find((file) => sourceFiles.has(file));
}

export function hasValueDependency(declaration: DependencyDecl) {
  if (ts.isImportTypeNode(declaration)) return false;
  if (ts.isImportEqualsDeclaration(declaration)) return !declaration.isTypeOnly;
  if (ts.isExportDeclaration(declaration)) {
    if (declaration.isTypeOnly) return false;
    if (!declaration.exportClause || !ts.isNamedExports(declaration.exportClause)) return true;
    const { elements } = declaration.exportClause;
    return elements.length === 0 || elements.some((el) => !el.isTypeOnly);
  }
  if (!ts.isImportDeclaration(declaration)) return true;
  const clause = declaration.importClause;
  if (!clause) return true;
  if (clause.isTypeOnly) return false;
  if (clause.name || (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings))) return true;
  const elements = clause.namedBindings?.elements;
  return elements !== undefined && (elements.length === 0 || elements.some((el) => !el.isTypeOnly));
}

export const isRelative = (spec: string) => /^\.{1,2}(?:\/|$)/u.test(spec);
export const modulePath = (spec: string) => spec.replace(/[?#].*$/u, "");
export const modulePackageName = (spec: string) =>
  modulePath(spec)
    .split("/", spec.startsWith("@") ? 2 : 1)
    .join("/");
export const stripExt = (path: string) => path.replace(sourceFilePattern, "");
export const normalizeModuleTarget = (path: string) => stripExt(path.replace(/\/+$/u, "")).replace(/\/index$/u, "");
export const isAtOrBelow = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
export const lineOf = (sf: ts.SourceFile, node: ts.Node) =>
  sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
export const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
