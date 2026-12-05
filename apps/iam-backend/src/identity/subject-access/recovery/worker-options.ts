export const DEFAULT_LEASE_DURATION_MS = 30_000;
export const DEFAULT_RETRY_DELAY_MS = 5_000;

export function requirePositiveSafeInteger(value: number, name: string) {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new RangeError(`Subject Access ${name} must be a positive safe integer`);
  return value;
}

export function safeErrorType(error: unknown) {
  if (typeof error !== "object" || error === null) return "UnknownError";
  try {
    const name: unknown = Reflect.get(error, "name");
    return typeof name === "string" && /^[A-Za-z][\w.-]{0,63}$/u.test(name) ? name : "UnknownError";
  } catch {
    return "UnknownError";
  }
}
