import { type SQL, type SQLWrapper, sql } from "drizzle-orm";
import type { FilterCondition, FilterExpression, FilterScalarValue, SearchScope } from "./filter-engine";

export const FILTER_MAX_CANDIDATE_CLAUSES = 64;

export interface FilterCompileContext {
  /** Root JSONB expression used by paths without a custom exact compiler. */
  readonly document?: SQLWrapper;
  /** Fully qualified DSL paths, including the enclosing exists paths. */
  readonly paths?: Readonly<Record<string, FilterPathHooks>>;
  /** Disable root-row candidate clauses and skip invoking candidate hooks. Defaults to true. */
  readonly includeCandidates?: boolean;
  /** Bind shared inputs for exact paths while leaving root-row candidates indexable. */
  readonly wrapExact?: (predicate: SQL) => SQL;
}

export interface FilterSqlScope {
  readonly document?: SQLWrapper;
  /** SQL alias bound by the immediately enclosing exists compiler. */
  readonly alias?: string;
}

export interface FilterPathHooks {
  /** An exact two-valued predicate. Return undefined to fall back to the JSONB compiler. */
  readonly compileCondition?: (condition: FilterCondition, scope: FilterSqlScope) => SQL | undefined;
  readonly compileExists?: (input: {
    /** Inspect the DSL shape here and use compileWhere to compile its values. */
    readonly where: FilterExpression;
    readonly scope: FilterSqlScope;
    readonly alias: string;
    /** Compile the predicate for one element of this collection. The caller binds alias. */
    readonly compileWhere: (document?: SQLWrapper) => SQL;
  }) => SQL | undefined;
  /**
   * Root-row clauses that must each be true whenever the exact condition matches an element.
   * Return separate clauses for conjuncts so they are counted individually against the candidate budget.
   */
  readonly extractCandidate?: (condition: FilterCondition) => readonly SQL[] | undefined;
}

export function compileFilter(filter: FilterExpression, scope: SearchScope, context: FilterCompileContext): SQL {
  const predicate = compileExactFilter(filter, scope, context);
  const exact = context.wrapExact?.(predicate) ?? predicate;
  if (context.includeCandidates === false || context.paths === undefined) return exact;
  const candidate = compileCandidateFilter(filter, context.paths);
  return candidate === undefined ? exact : sql`(${candidate} AND ${exact})`;
}

function compileExactFilter(filter: FilterExpression, scope: SearchScope, context: FilterCompileContext): SQL {
  let nextAlias = 1;

  function compile(node: FilterExpression, search: SearchScope, scope: FilterSqlScope, prefix: string): SQL {
    if ("and" in node) {
      return joinBooleanExpressions(
        node.and.map((child) => compile(child, search, scope, prefix)),
        sql` AND `,
      );
    }
    if ("or" in node) {
      return joinBooleanExpressions(
        node.or.map((child) => compile(child, search, scope, prefix)),
        sql` OR `,
      );
    }
    if ("not" in node) return sql`NOT (${compile(node.not, search, scope, prefix)})`;
    if ("exists" in node) {
      const { path, where } = node.exists;
      const fullPath = qualifyPath(prefix, path);
      const collection = search.collectionByPath.get(path);
      if (collection === undefined) throw new Error("Filter collection path does not match the engine");
      const alias = `filter_scope_${nextAlias++}`;
      const compileWhere = (document?: SQLWrapper) => compile(where, collection.scope, { document, alias }, fullPath);
      const custom = getPathHooks(context.paths, fullPath)?.compileExists?.({ where, scope, alias, compileWhere });
      if (custom !== undefined) return sql`(${custom})`;

      const identifier = sql.identifier(alias);
      return sql`EXISTS (
        SELECT 1
        FROM jsonb_array_elements(${jsonbAtPath(scope.document, collection.segments)})
          AS ${identifier}(value)
        WHERE ${compileWhere(sql`${identifier}.value`)}
      )`;
    }

    const condition = postgresCondition(node);
    if (condition === undefined) return sql`FALSE`;
    const custom = getPathHooks(context.paths, qualifyPath(prefix, condition.field))?.compileCondition?.(
      condition,
      scope,
    );
    if (custom !== undefined) return sql`(${custom})`;
    const comparable = search.comparableByPath.get(condition.field);
    if (comparable === undefined) throw new Error("Filter field path does not match the engine");
    return compileJsonbCondition(condition, jsonbAtPath(scope.document, comparable.segments));
  }

  return compile(filter, scope, { document: context.document }, "");
}

function compileCandidateFilter(filter: FilterExpression, paths: NonNullable<FilterCompileContext["paths"]>) {
  let remaining = FILTER_MAX_CANDIDATE_CLAUSES;

  function collect(node: FilterExpression, prefix: string): SQL | undefined {
    // A positive match through NOT does not imply a match for its child.
    if (remaining < 0 || "not" in node) return undefined;
    if ("exists" in node) return collect(node.exists.where, qualifyPath(prefix, node.exists.path));
    if ("and" in node) {
      const clauses = node.and.map((child) => collect(child, prefix)).filter((clause) => clause !== undefined);
      return clauses.length > 0 ? joinBooleanExpressions(clauses, sql` AND `) : undefined;
    }
    if ("or" in node) {
      const saved = remaining;
      const clauses: SQL[] = [];
      for (const child of node.or) {
        const clause = collect(child, prefix);
        // Every disjunct must be covered, since any one may match.
        if (clause === undefined) {
          if (remaining >= 0) remaining = saved;
          return undefined;
        }
        clauses.push(clause);
      }
      return joinBooleanExpressions(clauses, sql` OR `);
    }

    const extractCandidate = getPathHooks(paths, qualifyPath(prefix, node.field))?.extractCandidate;
    if (extractCandidate === undefined) return undefined;
    const condition = postgresCondition(node);
    if (condition === undefined) return undefined;
    const clauses = extractCandidate(condition);
    if (!clauses?.length) return undefined;
    remaining -= clauses.length;
    if (remaining < 0) return undefined;
    return joinBooleanExpressions(
      clauses.map((clause) => sql`(${clause})`),
      sql` AND `,
    );
  }

  const candidate = collect(filter, "");
  return remaining < 0 ? undefined : candidate;
}

function qualifyPath(prefix: string, path: string): string {
  return prefix === "" ? path : `${prefix}.${path}`;
}

function getPathHooks(paths: FilterCompileContext["paths"], path: string): FilterPathHooks | undefined {
  return paths && Object.hasOwn(paths, path) ? paths[path] : undefined;
}

function compileJsonbCondition(condition: FilterCondition, fieldValue: SQL): SQL {
  if (condition.op === "eq")
    return sql`COALESCE(${fieldValue} = ${JSON.stringify(condition.value)}::text::jsonb, FALSE)`;
  if (condition.op === "containsAll")
    return sql`COALESCE(${fieldValue} @> ${JSON.stringify(condition.value)}::text::jsonb, FALSE)`;
  if (condition.op === "containsAny") {
    return joinBooleanExpressions(
      condition.value.map((value) => sql`COALESCE(${fieldValue} @> ${JSON.stringify([value])}::text::jsonb, FALSE)`),
      sql` OR `,
    );
  }
  return joinBooleanExpressions(
    condition.value.map((value) => sql`COALESCE(${fieldValue} = ${JSON.stringify(value)}::text::jsonb, FALSE)`),
    sql` OR `,
  );
}

function postgresCondition(condition: FilterCondition): FilterCondition | undefined {
  if (condition.op === "eq") return isPostgresRepresentable(condition.value) ? condition : undefined;
  const values = condition.value.filter(isPostgresRepresentable);
  if (values.length === 0 || (condition.op === "containsAll" && values.length !== condition.value.length)) {
    return undefined;
  }
  return values.length === condition.value.length ? condition : { ...condition, value: values };
}

function isPostgresRepresentable(value: FilterScalarValue): boolean {
  return typeof value !== "string" || (!value.includes("\0") && value.isWellFormed());
}

/** Bind PostgreSQL-representable strings as unbounded text, preserving values longer than the column width. */
export function textArray(values: readonly string[]): SQL {
  if (values.length === 0) return sql`ARRAY[]::text[]`;
  return sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}::text`),
    sql`, `,
  )}]`;
}

/**
 * Build a root-row JSONB candidate for scalar eq/in. Pass storage keys from the caller's
 * allowlist, using null to iterate an array. Always pair the result with an exact predicate.
 */
export function jsonbPathEqualsAny(
  document: SQLWrapper,
  path: readonly (string | null)[],
  values: readonly FilterScalarValue[],
): SQL {
  const distinct = [...new Set(values.filter(isPostgresRepresentable))];
  if (distinct.length === 0) return sql`FALSE`;
  const accessor = path.map((key) => (key === null ? "[*]" : `.${JSON.stringify(key)}`)).join("");
  const comparison = distinct.map((value) => `@ == ${JSON.stringify(value)}`).join(" || ");
  const jsonpath = `lax $${accessor} ? (${comparison})`;
  return sql`${document} @? (${jsonpath}::jsonpath)`;
}

function jsonbAtPath(document: SQLWrapper | undefined, segments: readonly string[]) {
  if (document === undefined) throw new Error("Filter compile context requires a JSONB document or an exact compiler");
  return sql`jsonb_extract_path(
    ${document},
    ${sql.join(
      segments.map((segment) => sql`${segment}`),
      sql`, `,
    )}
  )`;
}

function joinBooleanExpressions(expressions: SQL[], separator: SQL) {
  return sql`(${sql.join(expressions, separator)})`;
}
