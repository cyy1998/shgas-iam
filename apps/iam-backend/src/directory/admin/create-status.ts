import type { z } from "zod";

// The published create contract requires status, but existing callers may omit it and use the storage default.
export function createStatusField<T extends z.ZodType>(schema: T) {
  return schema.optional() as z.ZodType<z.output<T>, z.input<T>>;
}
