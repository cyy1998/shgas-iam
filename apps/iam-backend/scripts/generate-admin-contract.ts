import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

const app = resolve(import.meta.dirname, "..");
const repo = resolve(app, "../..");
const routerPath = resolve(app, "src/surfaces/admin/trpc/trpc.router.ts");
const outputPath = resolve(repo, "packages/contracts-directory/src/admin-router.generated.ts");
const config = ts.getParsedCommandLineOfConfigFile(
  resolve(app, "tsconfig.json"),
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    },
  },
);
if (!config) throw new Error("Unable to read the IAM Backend tsconfig");

const program = ts.createProgram([routerPath], config.options);
const checker = program.getTypeChecker();
const source = program.getSourceFile(routerPath);
const moduleSymbol = source && checker.getSymbolAtLocation(source);
const appRouter = moduleSymbol && checker.getExportsOfModule(moduleSymbol).find(({ name }) => name === "AppRouter");
if (!appRouter) throw new Error("Unable to resolve AppRouter");

function field(type: ts.Type, name: string): ts.Type {
  const symbol = type.getProperty(name);
  if (!symbol) throw new Error(`Missing ${name} in ${checker.typeToString(type)}`);
  return checker.getTypeOfSymbol(symbol);
}

const enumImports = new Map<string, Set<string>>();
const aliases = new Map<ts.Type, string>();
const shapes = new Map<string, string>();

function renderType(type: ts.Type): string {
  const flags = type.flags;
  if (flags & ts.TypeFlags.Any) throw new Error("Admin router exposes an any type");
  if (flags & ts.TypeFlags.EnumLike) {
    const symbol = type.getSymbol();
    const declaration = symbol?.declarations?.[0];
    const owner = declaration && ts.isEnumMember(declaration) ? declaration.parent : declaration;
    const location = owner?.getSourceFile().fileName.match(/\/packages\/(contracts-[^/]+)\/src\//)?.[1];
    if (!owner || !ts.isEnumDeclaration(owner) || !location) {
      throw new Error(`Admin router exposes an enum outside the shared contracts: ${checker.typeToString(type)}`);
    }
    const pkg = `@iam/${location}`;
    const name = owner.name.text;
    const names = enumImports.get(pkg) ?? new Set<string>();
    names.add(name);
    enumImports.set(pkg, names);
    return checker.typeToString(type);
  }
  if (type.isUnion() || type.isIntersection()) {
    const operator = type.isUnion() ? " | " : " & ";
    return `(${type.types.map(renderType).join(operator)})`;
  }
  if (!(flags & ts.TypeFlags.Object)) return checker.typeToString(type);

  if (type.getSymbol()?.name === "Date") return "Date";
  if (checker.isArrayType(type)) {
    const element = checker.getIndexTypeOfType(type, ts.IndexKind.Number);
    if (!element) throw new Error("Array has no element type");
    return `${type.getSymbol()?.name === "ReadonlyArray" ? "ReadonlyArray" : "Array"}<${renderType(element)}>`;
  }
  if (checker.isTupleType(type) || type.getCallSignatures().length || type.getConstructSignatures().length) {
    throw new Error(`Unsupported Admin router type: ${checker.typeToString(type)}`);
  }

  const existing = aliases.get(type);
  if (existing) return existing;
  const name = `Shape${aliases.size + 1}`;
  aliases.set(type, name);
  const indexes = checker
    .getIndexInfosOfType(type)
    .map(
      ({ keyType, type, isReadonly }) =>
        `${isReadonly ? "readonly " : ""}[key: ${renderType(keyType)}]: ${renderType(type)};`,
    );
  const properties = type.getProperties().map((symbol) => {
    const optional = symbol.flags & ts.SymbolFlags.Optional ? "?" : "";
    const readonly = symbol.declarations?.some(
      (node) =>
        ts.canHaveModifiers(node) &&
        ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ReadonlyKeyword),
    )
      ? "readonly "
      : "";
    return `${readonly}${JSON.stringify(symbol.name)}${optional}: ${renderType(checker.getTypeOfSymbol(symbol))};`;
  });
  shapes.set(name, `{ ${[...indexes, ...properties].join(" ")} }`);
  return name;
}

function renderProcedures(record: ts.Type): string {
  return `{ ${record
    .getProperties()
    .map(({ name }) => {
      const node = field(record, name);
      if (!node.getProperty("_def")) return `${JSON.stringify(name)}: ${renderProcedures(node)};`;
      const def = field(node, "_def");
      const kind = checker.typeToString(field(def, "type"));
      const procedure =
        kind === '"query"' ? "TRPCQueryProcedure" : kind === '"mutation"' ? "TRPCMutationProcedure" : undefined;
      if (!procedure) throw new Error(`Unsupported Admin procedure: ${name} ${kind}`);
      const types = field(def, "$types");
      return `${JSON.stringify(name)}: ${procedure}<{
      input: ${renderType(field(types, "input"))};
      output: ${renderType(field(types, "output"))};
      meta: ${renderType(field(node, "meta"))};
      errorShape: ${renderType(field(types, "errorShape"))};
    }>;`;
    })
    .join("\n")} }`;
}

const definition = field(checker.getDeclaredTypeOfSymbol(appRouter), "_def");
const root = field(field(definition, "_config"), "$types");
const errorShape = renderType(field(root, "errorShape"));
const transformer = renderType(field(root, "transformer"));
const procedures = renderProcedures(field(definition, "record"));
const imports = [...enumImports].map(
  ([pkg, names]) => `import type { ${[...names].sort().join(", ")} } from "${pkg}";`,
);
const content = `// Generated by pnpm --filter @iam/backend contract:generate.
${imports.join("\n")}
import type { TRPCBuiltRouter, TRPCMutationProcedure, TRPCQueryProcedure } from "@trpc/server";

${[...shapes].map(([name, shape]) => `type ${name} = ${shape};`).join("\n\n")}

export type AppRouter = TRPCBuiltRouter<
  { ctx: object; meta: object; errorShape: ${errorShape}; transformer: ${transformer} },
  ${procedures}
>;
`;
const formatted = execFileSync("pnpm", ["exec", "biome", "format", "--stdin-file-path", outputPath], {
  cwd: repo,
  encoding: "utf8",
  input: content,
});
if (process.argv.includes("--check")) {
  if (formatted !== readFileSync(outputPath, "utf8"))
    throw new Error("Run pnpm --filter @iam/backend contract:generate");
} else {
  writeFileSync(outputPath, formatted);
}
