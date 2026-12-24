import ts from "typescript";
import { backendSource } from "./architecture-backend-interfaces.ts";
import { isAtOrBelow, lineOf, modulePath, type Report, stripExt, unwrapExpression } from "./architecture-sources.ts";

export const reactPackages = new Set(["react", "react-dom", "react-router", "react-router-dom"]);
export const isAntDesign = (pkg: string) => pkg === "antd" || pkg.startsWith("@ant-design/");
const isHono = (pkg: string) => pkg === "hono" || pkg.startsWith("@hono/");
const isRuntime = (pkg: string) => pkg === "bun" || pkg.startsWith("node:") || pkg.startsWith("bun:");
const storagePackages = new Set(["drizzle-orm", "drizzle-zod", "postgres", "ioredis", "pg-boss"]);

export function forbiddenContractPackage(pkg: string) {
  return (
    isHono(pkg) ||
    pkg === "@trpc/server" ||
    storagePackages.has(pkg) ||
    reactPackages.has(pkg) ||
    isAntDesign(pkg) ||
    isRuntime(pkg)
  );
}

export function forbiddenFrontendDomainPackage(pkg: string) {
  return (
    reactPackages.has(pkg) || isAntDesign(pkg) || pkg.startsWith("@trpc/") || pkg === "cap-widget" || isRuntime(pkg)
  );
}

export function forbiddenGatewayPackage(layer: string, pkg: string, specifier: string) {
  return (
    isHono(pkg) ||
    pkg === "postgres" ||
    pkg === "pino" ||
    (layer === "domain" && pkg === "yaml") ||
    isAtOrBelow(modulePath(specifier), "@iam/contracts-core/http") ||
    isRuntime(pkg)
  );
}

const backendCoreModules = new Set([
  "directory/admin/audit-schema",
  "directory/client/admin-schema",
  "directory/client/internal/admin-types",
  "directory/client/sso-schema",
  "directory/position/admin-schema",
  "directory/role/admin-schema",
  "directory/user/internal/admin-schema",
  "documents/core/custom-attribute-fields",
  "documents/filter-engine/filter-ast",
  "documents/filter-engine/filter-engine",
  "documents/filter-engine/filter-eval",
  "documents/filter-engine/filter-values",
  "documents/filter-engine/filter-transport",
  "documents/filter-engine/index",
  "documents/core/user/admission-evaluator",
  "documents/core/user/document-projection",
  "documents/core/user/user-document-filter",
  "documents/core/user/build/document-build-input",
  "documents/core/user/build/document-builder.core",
  "identity/login-restriction/login-restriction",
  "identity/authentication/internal/wechat-qr/wechat-qr-completion.use-case",
  "identity/subject-access/login",
  "identity/subject-access/projection",
  "protocols/authentication-continuation",
  "protocols/custom-sso/protocol/authorization",
  "protocols/custom-sso/protocol/continuation",
  "protocols/custom-sso/protocol/operations",
  "protocols/custom-sso/protocol/ports",
  "protocols/custom-sso/protocol/refresh",
  "protocols/custom-sso/protocol/token-authentication",
  "protocols/oidc/authorization",
  "protocols/oidc/continuation",
  "protocols/oidc/tokens",
  "protocols/oidc/logout",
  "protocols/oidc/userinfo",
  "protocols/oidc/ports",
  "protocols/oidc/refresh",
  "protocols/oidc/token-record",
  "protocols/oidc/wire",
]);

export function isBackendCore(file: string) {
  const path = stripExt(file.slice(backendSource.length + 1));
  return (
    backendCoreModules.has(path) ||
    /^(?:directory\/domain|platform\/(?:unit-of-work|runtime\/(?:audit|pagination)))\//u.test(path) ||
    (/^(?:directory|documents|identity|protocols)\//u.test(path) &&
      /(?:-core|[.-]policy|\/effective-roles)$/u.test(path)) ||
    /^identity\/authentication\/internal\/login\/login-with-[^/]+\.use-case$/u.test(path)
  );
}

export function forbiddenBackendCoreDependency(pkg: string, target: string) {
  return (
    storagePackages.has(pkg) ||
    isHono(pkg) ||
    pkg.startsWith("@bull-board/") ||
    pkg === "@trpc/server" ||
    pkg === "@cap.js/server" ||
    pkg === "pngjs" ||
    isAtOrBelow(target, `${backendSource}/platform/db`) ||
    isAtOrBelow(target, `${backendSource}/platform/http`) ||
    isAtOrBelow(target, `${backendSource}/platform/runtime/redis`)
  );
}

const browserGlobals = new Set([
  "window",
  "self",
  "document",
  "localStorage",
  "sessionStorage",
  "navigator",
  "location",
  "fetch",
  "EventSource",
  "XMLHttpRequest",
  "PopStateEvent",
  "history",
]);
const gatewayGlobals = new Set(["fetch", "process", "Bun"]);
const backendCoreGlobals = new Set(["fetch"]);

function isReference(node: ts.Identifier) {
  const parent = node.parent;
  if (ts.isShorthandPropertyAssignment(parent)) return true;
  if ("name" in parent && parent.name === node) return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  return (
    !ts.isImportOrExportSpecifier(parent) &&
    !ts.isLabeledStatement(parent) &&
    !ts.isBreakStatement(parent) &&
    !ts.isContinueStatement(parent)
  );
}

// Bind only this source. No DOM libraries or dependency resolution are needed to recognize local shadowing.
function localTypeChecker(sourceFile: ts.SourceFile) {
  const options = { noLib: true, noResolve: true, types: [], allowJs: true };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) => (name === sourceFile.fileName ? sourceFile : undefined);
  return ts.createProgram([sourceFile.fileName], options, host).getTypeChecker();
}

type PurityRule =
  | "frontend-domain-purity"
  | "backend-core-purity"
  | "gateway-domain-purity"
  | "gateway-application-purity";

function isPropertyBase(node: ts.Identifier) {
  let current: ts.Node = node;
  while (
    current.parent &&
    (ts.isParenthesizedExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isTypeAssertionExpression(current.parent) ||
      ts.isSatisfiesExpression(current.parent) ||
      ts.isNonNullExpression(current.parent))
  ) {
    current = current.parent;
  }
  return (
    current.parent !== undefined &&
    (ts.isPropertyAccessExpression(current.parent) || ts.isElementAccessExpression(current.parent)) &&
    current.parent.expression === current
  );
}

export function checkGlobalReferences(sourceFile: ts.SourceFile, ruleId: PurityRule, report: Report) {
  const forbidden =
    ruleId === "frontend-domain-purity"
      ? browserGlobals
      : ruleId === "backend-core-purity"
        ? backendCoreGlobals
        : gatewayGlobals;
  let checker: ts.TypeChecker | undefined;
  function check(node: ts.Node) {
    let reference: ts.Identifier;
    let name: string;
    if (ts.isIdentifier(node) && isReference(node)) {
      if (node.text === "globalThis" && !isPropertyBase(node)) {
        reference = node;
        name = "globalThis";
      } else {
        reference = node;
        name = node.text;
        if (!forbidden.has(name)) return;
      }
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const object = unwrapExpression(node.expression);
      if (!ts.isIdentifier(object) || object.text !== "globalThis") return;
      reference = object;
      if (ts.isPropertyAccessExpression(node)) name = node.name.text;
      else if (ts.isStringLiteralLike(node.argumentExpression)) name = node.argumentExpression.text;
      else name = "globalThis";
      if (name !== "globalThis" && !forbidden.has(name)) return;
    } else return;
    checker ??= localTypeChecker(sourceFile);
    if (checker.resolveName(reference.text, reference, ts.SymbolFlags.Value, false)?.declarations?.length) return;
    report(ruleId, sourceFile.fileName, lineOf(sourceFile, node), `Do not use global "${name}" in pure code.`);
  }

  function visit(node: ts.Node) {
    if (ts.isPartOfTypeNode(node)) return;
    check(node);
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
}
