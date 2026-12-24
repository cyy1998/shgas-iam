import { createSessionKernel } from "@backend/identity/session-kernel";
import type { Database } from "@backend/platform/db";

export const unusedDb = new Proxy({} as Database, {
  get() {
    throw new Error("Unexpected database operation");
  },
});
export function unusedKernel() {
  return createSessionKernel({
    db: unusedDb,
    readSessionTtls: async () => {
      throw new Error("Unexpected session lookup");
    },
  });
}
