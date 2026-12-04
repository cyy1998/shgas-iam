export function predicate<Op extends string, Value>(field: string, op: Op, value: Value) {
  return { field, op, value };
}

export function is<Value>(field: string, value: Value) {
  return predicate(field, "eq", value);
}

export function within<Filter>(path: string, where: Filter) {
  return { exists: { path, where } };
}

export function withinEmployment<Filter>(where: Filter) {
  return within("employments", where);
}

export function and<Filter extends unknown[]>(...filters: Filter) {
  return { and: filters };
}

export function or<Filter extends unknown[]>(...filters: Filter) {
  return { or: filters };
}

export function not<Filter>(filter: Filter) {
  return { not: filter };
}
