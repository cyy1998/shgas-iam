import type { FilterExpression } from "@iam/contracts-core/document-filter";
import { comparableCondition } from "../filter-values";

function readPath(document: unknown, path: string): unknown {
  let value = document;
  for (const field of path.split(".")) {
    if (typeof value !== "object" || value === null || Array.isArray(value) || !Object.hasOwn(value, field))
      return undefined;
    value = Reflect.get(value, field);
  }
  return value;
}

/** Evaluate a parsed filter against its public document projection. */
export function evaluateFilter(filter: FilterExpression, document: unknown): boolean {
  if ("and" in filter) return filter.and.every((child) => evaluateFilter(child, document));
  if ("or" in filter) return filter.or.some((child) => evaluateFilter(child, document));
  if ("not" in filter) return !evaluateFilter(filter.not, document);
  if ("exists" in filter) {
    const { path, where } = filter.exists;
    const collection = readPath(document, path);
    return Array.isArray(collection) && collection.some((item) => evaluateFilter(where, item));
  }

  const condition = comparableCondition(filter);
  if (!condition) return false;
  const value = readPath(document, condition.field);
  switch (condition.op) {
    case "eq":
      return value === condition.value;
    case "in":
      return condition.value.some((candidate) => value === candidate);
    case "containsAny":
      return Array.isArray(value) && condition.value.some((candidate) => value.includes(candidate));
    case "containsAll":
      return Array.isArray(value) && condition.value.every((candidate) => value.includes(candidate));
  }
}
