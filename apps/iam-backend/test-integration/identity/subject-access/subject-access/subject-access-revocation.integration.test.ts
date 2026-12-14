import { expect, test } from "bun:test";
import { createAdminSessionCommands } from "@backend/identity/session-management/admin";
import { createSubjectAccessSessionStack } from "@backend/identity/subject-access";
import { createSourceUnitOfWork } from "@backend/platform/db";
import { auditLogs } from "@backend/platform/db/schema/public";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";

const pg = useDrizzlePostgresTestHarness();
test("captured targets retain their original owner, exclude the actor and revoke a duplicate exactly once", async () => {
  const { db } = pg();
  const user = await seedUser(db);
  const { kernel, operations } = createSubjectAccessSessionStack({
    db,
    readSessionTtls: async () => ({ userSessionTtlSeconds: 300, clientSessionTtlSeconds: 120 }),
  });
  const issue = () =>
    operations.run(async (op) => {
      const sessions = kernel.forOperation(op);
      const root = await sessions.createUserSession({
        ...(await op.acquireForLogin(user.subjectIdentifier)),
        amr: ["pwd"],
      });
      const id = root.observation.userSession.userSessionId;
      return {
        kind: "userSession" as const,
        id,
        instance: id,
        subjectIdentifier: user.subjectIdentifier,
        userSessionId: id,
      };
    });
  const [actor, target, later] = await Promise.all([issue(), issue(), issue()]);
  const commands = createAdminSessionCommands({ uow: createSourceUnitOfWork(db, { warn() {} }) });
  const context = { actorType: "admin" as const, actorUserId: user.id, principalSessionId: actor.id };
  const targets = [actor, target, target, { ...later, instance: target.id }];
  const result = await commands.revokeSessions({ target: { type: "captured", targets } }, context, context);
  expect(result.result.batch?.results.map((r) => r.status)).toEqual(["excluded", "terminated", "replaced"]);
  expect(result.result.sessions).toMatchObject({ excluded: 1, userSessionsTerminated: 1 });
  expect(await db.$count(auditLogs)).toBe(1);
  await operations.run(async (op) => {
    const sessions = kernel.forOperation(op);
    for (const session of [actor, later])
      expect((await sessions.resolveUserSessionById(session.id)).status).toBe("resolved");
    expect((await sessions.resolveUserSessionById(target.id)).status).toBe("terminated");
  });
});
