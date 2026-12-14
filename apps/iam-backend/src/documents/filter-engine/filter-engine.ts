import { z } from "zod";
import {
  buildSearchScope,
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
      op: z.string(),
      value: z.unknown(),
    })
    .strict()
    .transform((condition, context) => {
      const comparable = scope.comparableByPath.get(condition.field)!;
      if (comparable.fact.kind === "scalar") {
        if (condition.op === "eq") {
          const value = comparable.fact.valueSchema.safeParse(condition.value);
          if (!value.success) {
            addInvalidValueIssue(context);
            return z.NEVER;
          }
          return {
            field: condition.field,
            op: "eq",
            value: value.data as FilterScalarValue,
          };
        }
        if (condition.op === "in") {
          const values = normalizeMembershipValues(condition.value, comparable.fact.valueSchema, context);
          if (values === z.NEVER) return z.NEVER;
          return { field: condition.field, op: "in", value: values };
        }
        addInvalidOperatorIssue(context);
        return z.NEVER;
      }

      if (condition.op !== "containsAny" && condition.op !== "containsAll") {
        addInvalidOperatorIssue(context);
        return z.NEVER;
      }
      const values = normalizeMembershipValues(condition.value, comparable.fact.itemValueSchema, context);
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

function validateFilterBudget(input: unknown, context: z.RefinementCtx) {
  const violation = findFilterBudgetViolation(input);
  if (violation === null) return;
  context.addIssue({ code: "custom", message: violation });
}

export function findFilterBudgetViolation(input: unknown): string | null {
  const pending: { value: unknown; depth: number }[] = [{ value: input, depth: 1 }];
  let nodes = 0;

  while (pending.length > 0) {
    const current = pending.pop()!;
    nodes += 1;
    if (current.depth > FILTER_MAX_DEPTH) return `Filter depth exceeds ${FILTER_MAX_DEPTH}`;
    if (nodes > FILTER_MAX_NODES) return `Filter node count exceeds ${FILTER_MAX_NODES}`;
    if (!isUnknownRecord(current.value)) continue;

    if (Array.isArray(current.value.value) && current.value.value.length > FILTER_MAX_RAW_VALUES) {
      return `Filter value contains more than ${FILTER_MAX_RAW_VALUES} raw items`;
    }

    for (const operator of ["and", "or"] as const) {
      const children = current.value[operator];
      if (!Array.isArray(children)) continue;
      if (children.length > FILTER_MAX_CHILDREN)
        return `Filter ${operator} contains more than ${FILTER_MAX_CHILDREN} children`;
      for (const child of children) pending.push({ value: child, depth: current.depth + 1 });
    }
    if ("not" in current.value) pending.push({ value: current.value.not, depth: current.depth + 1 });
    if (isUnknownRecord(current.value.exists) && "where" in current.value.exists) {
      pending.push({
        value: current.value.exists.where,
        depth: current.depth + 1,
      });
    }
  }
  return null;
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
