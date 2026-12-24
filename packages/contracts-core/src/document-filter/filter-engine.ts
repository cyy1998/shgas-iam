import { z } from "zod";
import {
  buildSearchScope,
  FILTER_OPERATORS,
  type FilterCondition,
  type FilterExpression,
  type FilterForShape,
  type FilterScalarValue,
  type SearchScope,
} from "./filter-ast";
import type { SearchFactShape, SearchObjectFact } from "./structure";

declare const parsedFilter: unique symbol;

export type ParsedFilter<Fields extends SearchFactShape> = FilterForShape<Fields> & z.$brand<typeof parsedFilter>;

export const FILTER_MAX_DEPTH = 8;
export const FILTER_MAX_NODES = 64;
export const FILTER_MAX_CHILDREN = 16;
export const FILTER_MAX_IN_VALUES = 50;
export const FILTER_MAX_RAW_VALUES = 500;

export class FilterValidationError extends Error {
  constructor() {
    super("Filter does not satisfy its structure or resource budget");
    this.name = new.target.name;
  }
}

export function createFilterEngine<const Fields extends SearchFactShape>(structure: SearchObjectFact<Fields>) {
  const scope = buildSearchScope(structure.fields);
  const filterSchema = z
    .unknown()
    .superRefine(validateFilterBudget)
    .pipe(createFilterExpressionSchema(scope)) as z.ZodType<FilterForShape<Fields>>;
  const parsedFilterSchema = filterSchema.brand<typeof parsedFilter>();

  function parse(input: unknown): ParsedFilter<Fields> {
    const parsed = parsedFilterSchema.safeParse(input);
    if (!parsed.success) throw new FilterValidationError();
    return parsed.data;
  }

  return { filterSchema, parsedFilterSchema, parse, scope };
}

function createFilterExpressionSchema(scope: SearchScope): z.ZodType<FilterExpression> {
  const conditionSchema = createConditionSchema(scope);
  const collectionSchemas = [...scope.collectionByPath.entries()].map(([path, collection]) =>
    z
      .object({
        exists: z
          .object({
            path: z.literal(path),
            where: createFilterExpressionSchema(collection.scope),
          })
          .strict(),
      })
      .strict(),
  );
  const expressionSchema: z.ZodType<FilterExpression> = z.lazy(() =>
    z.union([
      conditionSchema,
      z
        .object({
          and: z.array(expressionSchema).min(1).max(FILTER_MAX_CHILDREN),
        })
        .strict(),
      z
        .object({
          or: z.array(expressionSchema).min(1).max(FILTER_MAX_CHILDREN),
        })
        .strict(),
      z.object({ not: expressionSchema }).strict(),
      ...collectionSchemas,
    ] as unknown as [z.ZodType<FilterExpression>, z.ZodType<FilterExpression>, ...z.ZodType<FilterExpression>[]]),
  );
  return expressionSchema;
}

function createConditionSchema(scope: SearchScope): z.ZodType<FilterCondition> {
  const paths = [...scope.comparableByPath.keys()];
  const pathSchema = z.enum(paths as [string, ...string[]]);
  return z
    .object({
      field: pathSchema,
      op: z.enum(FILTER_OPERATORS),
      value: z.unknown(),
    })
    .strict()
    .transform((condition, context) => {
      const comparable = scope.comparableByPath.get(condition.field);
      if (!comparable?.operators.includes(condition.op)) {
        addInvalidOperatorIssue(context);
        return z.NEVER;
      }
      const { fact } = comparable;
      const schema = fact.kind === "scalar" ? fact.valueSchema : fact.itemValueSchema;
      if (condition.op === "eq") {
        const value = schema.safeParse(condition.value);
        if (!value.success) {
          addInvalidValueIssue(context);
          return z.NEVER;
        }
        return { field: condition.field, op: condition.op, value: value.data as FilterScalarValue };
      }
      const values = normalizeMembershipValues(condition.value, schema, context);
      if (values === z.NEVER) return z.NEVER;
      return { field: condition.field, op: condition.op, value: values };
    });
}

function normalizeMembershipValues(
  input: unknown,
  valueSchema: z.ZodType,
  context: z.RefinementCtx,
): FilterScalarValue[] | typeof z.NEVER {
  if (!Array.isArray(input) || input.length === 0) {
    addInvalidValueIssue(context);
    return z.NEVER;
  }
  const normalized: FilterScalarValue[] = [];
  const distinct = new Set<FilterScalarValue>();
  for (const rawValue of input) {
    const value = valueSchema.safeParse(rawValue);
    if (!value.success) {
      addInvalidValueIssue(context);
      return z.NEVER;
    }
    const typedValue = value.data as FilterScalarValue;
    if (distinct.has(typedValue)) continue;
    distinct.add(typedValue);
    if (distinct.size > FILTER_MAX_IN_VALUES) {
      context.addIssue({
        code: "custom",
        path: ["value"],
        params: { limit: "distinct" },
        message: `Filter value contains more than ${FILTER_MAX_IN_VALUES} distinct items`,
      });
      return z.NEVER;
    }
    normalized.push(typedValue);
  }
  return normalized;
}

function addInvalidOperatorIssue(context: z.RefinementCtx) {
  context.addIssue({
    code: "custom",
    path: ["op"],
    message: "Filter operator does not match the selected Search Document field",
  });
}

function addInvalidValueIssue(context: z.RefinementCtx) {
  context.addIssue({
    code: "custom",
    path: ["value"],
    message: "Filter value does not match the selected Search Document field",
  });
}

export type FilterIssue = {
  path: PropertyKey[];
  limit?: BudgetViolation["limit"] | "distinct";
};

// Each recursive union reports paths relative to its own expression.
export function findFilterIssue(issues: readonly z.core.$ZodIssue[]): FilterIssue | undefined {
  for (const issue of issues) {
    if (issue.code === "custom") return { path: issue.path, limit: issue.params?.limit };
    if (issue.code !== "invalid_union") continue;
    for (const branch of issue.errors) {
      const nested = findFilterIssue(branch);
      if (nested) return { path: [...issue.path, ...nested.path], limit: nested.limit };
    }
  }
}

function validateFilterBudget(input: unknown, context: z.RefinementCtx) {
  const violation = filterBudgetIssue(input);
  if (violation === null) return;
  const { path, limit, message } = violation;
  context.addIssue({ code: "custom", message, path, params: { limit } });
}

type BudgetViolation = {
  path: (string | number)[];
  limit: "depth" | "nodes" | "raw" | "children";
  message: string;
};

export function findFilterBudgetViolation(input: unknown): string | null {
  return filterBudgetIssue(input)?.message ?? null;
}

function filterBudgetIssue(input: unknown): BudgetViolation | null {
  const pending: { value: unknown; depth: number; path: (string | number)[] }[] = [
    { value: input, depth: 1, path: [] },
  ];
  let nodes = 0;

  for (let current = pending.pop(); current; current = pending.pop()) {
    const { value, depth, path } = current;
    nodes += 1;
    if (depth > FILTER_MAX_DEPTH) return { path, limit: "depth", message: `Filter depth exceeds ${FILTER_MAX_DEPTH}` };
    if (nodes > FILTER_MAX_NODES)
      return { path, limit: "nodes", message: `Filter node count exceeds ${FILTER_MAX_NODES}` };
    if (!isUnknownRecord(value)) continue;

    if (Array.isArray(value.value) && value.value.length > FILTER_MAX_RAW_VALUES) {
      return { path, limit: "raw", message: `Filter value contains more than ${FILTER_MAX_RAW_VALUES} raw items` };
    }

    for (const operator of ["and", "or"] as const) {
      const children = value[operator];
      if (!Array.isArray(children)) continue;
      if (children.length > FILTER_MAX_CHILDREN) {
        return {
          path,
          limit: "children",
          message: `Filter ${operator} contains more than ${FILTER_MAX_CHILDREN} children`,
        };
      }
      for (let index = children.length - 1; index >= 0; index--) {
        pending.push({ value: children[index], depth: depth + 1, path: [...path, operator, index] });
      }
    }
    if ("not" in value) pending.push({ value: value.not, depth: depth + 1, path: [...path, "not"] });
    if (isUnknownRecord(value.exists) && "where" in value.exists) {
      pending.push({ value: value.exists.where, depth: depth + 1, path: [...path, "exists", "where"] });
    }
  }
  return null;
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
