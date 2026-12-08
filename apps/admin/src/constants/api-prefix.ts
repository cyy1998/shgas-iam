export function normalizeApiPrefix(value = "/api/iam") {
  return value.trim().replace(/\/+$/, "");
}
