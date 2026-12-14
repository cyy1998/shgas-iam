import { createSubjectAccessSessionStack } from "@backend/identity/subject-access";
import type { Database } from "@backend/platform/db";
import { seedUser } from "@backend/platform/db/testing";
export function unexpected(): never {
  throw new Error("unexpected dependency");
}
export const clientAuthRateLimiter = {
  checkBlocked: async () => ({ blocked: false as const }),
  recordFailure: unexpected,
  clear: async () => {},
};
export async function login(db: Database) {
  const { subjectIdentifier } = await seedUser(db);
  const { kernel, operations } = createSubjectAccessSessionStack({
    db,
    readSessionTtls: async () => ({ userSessionTtlSeconds: 3600, clientSessionTtlSeconds: 1800 }),
  });
  const { bearer } = await operations.run(async (op) =>
    kernel.forOperation(op).createUserSession({ ...(await op.acquireForLogin(subjectIdentifier)), amr: ["pwd"] }),
  );
  const subjectFacts = {
    read: async (id: string) =>
      id === subjectIdentifier
        ? {
            subjectIdentifier,
            sourceVersion: "1",
            profile: { username: "mei", name: "梅", phone: null },
            employments: [],
          }
        : null,
  };
  return { db, kernel, run: operations.run, globalSessionToken: bearer, subjectIdentifier, subjectFacts };
}
