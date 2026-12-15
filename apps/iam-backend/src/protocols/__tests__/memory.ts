import { createSessionKernel } from "@backend/identity/session-kernel";
import { requireSubjectAccessOperation, type SubjectAccessOperation } from "@backend/identity/subject-access";
import type { Database } from "@backend/platform/db";

export const unusedDb = new Proxy({} as Database, {
  get() {
    throw new Error("Unexpected database operation");
  },
});
export function unusedKernel() {
  return createSessionKernel<SubjectAccessOperation>({
    db: unusedDb,
    assertOperationActive: requireSubjectAccessOperation,
    readSessionTtls: async () => {
      throw new Error("Unexpected session lookup");
    },
  });
}
