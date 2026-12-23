import { expect, test } from "bun:test";
import { createSubjectAccessSessionStack } from "@backend/identity/subject-access";
import { users } from "@backend/platform/db/schema/public";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { UserStatus } from "@iam/contracts-core";
import { eq, sql } from "drizzle-orm";

const getPg = useDrizzlePostgresTestHarness();
test("an in-flight permission remains valid while subsequent reads observe disable and re-enable immediately", async () => {
  const { db } = getPg();
  const user = await seedUser(db);
  const { kernel, operations } = createSubjectAccessSessionStack({
    db,
    readSessionTtls: async () => ({ userSessionTtlSeconds: 3600, clientSessionTtlSeconds: 1800 }),
  });
  const op = operations.createOperation();
  const login = await op.acquireForLogin(user.subjectIdentifier);
  const sessions = kernel.forOperation(op);
  const root = await sessions.createUserSession({ ...login, amr: ["pwd"] });
  const resolve = () => operations.run((current) => kernel.forOperation(current).resolveUserSession(root.bearer));
  await db
    .update(users)
    .set({ status: UserStatus.Disable, accessVersion: sql`${users.accessVersion}+1` })
    .where(eq(users.id, user.id));
  expect(() => op.requirePermission(user.subjectIdentifier)).not.toThrow();
  expect(await resolve()).toEqual({ status: "user_disabled" });
  await db.update(users).set({ status: UserStatus.Enable }).where(eq(users.id, user.id));
  expect(await resolve()).toEqual({ status: "version_stale" });
  expect(await operations.run((current) => current.acquireForLogin(user.subjectIdentifier))).toEqual({
    userId: user.id,
    accessVersion: 2,
  });
  op.close();
});
