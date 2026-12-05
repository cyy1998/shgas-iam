export function parseCommandDeadline(value: string | undefined, defaultMs = 30_000) {
  const deadlineMs = value === undefined ? defaultMs : Number(value);
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 300_000)
    throw new RangeError("deadline-ms must be between 1 and 300000");
  return deadlineMs;
}
