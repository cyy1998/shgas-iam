import type { FilterCondition, FilterScalarValue } from "@iam/contracts-core/document-filter";

// Both evaluators treat strings that cannot occur in a stored document as non-matches.
export function comparableCondition(condition: FilterCondition): FilterCondition | undefined {
  if (condition.op === "eq") return isPostgresRepresentable(condition.value) ? condition : undefined;
  const values = condition.value.filter(isPostgresRepresentable);
  if (values.length === 0 || (condition.op === "containsAll" && values.length !== condition.value.length)) {
    return undefined;
  }
  return values.length === condition.value.length ? condition : { ...condition, value: values };
}

export function isPostgresRepresentable(value: FilterScalarValue): boolean {
  return typeof value !== "string" || (!value.includes("\0") && value.isWellFormed());
}
