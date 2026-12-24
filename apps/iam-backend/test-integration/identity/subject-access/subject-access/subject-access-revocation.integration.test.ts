import { expect, test } from "bun:test";
import { createAdminSessionCommands } from "@backend/identity/session-management/admin";
import { createSubjectAccessSessionStack } from "@backend/identity/subject-access";
import { createSourceUnitOfWork } from "@backend/platform/db";
import { auditLogs } from "@backend/platform/db/schema/public";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";

const pg = useDrizzlePostgresTestHarness();
test("revokes only the specified root and audits the idempotent retry", async () => {
  const { db } = pg();
  const user = await seedUser(db);
  const { kernel, checkLogin } = createSubjectAccessSessionStack({
    db,
    readSessionTtls: async () => ({ userSessionTtlSeconds: 300, clientSessionTtlSeconds: 120 }),
  });
  const issue = () =>
    kernel.run(async (sessions) => {
      const root = await sessions.createUserSession({
        ...(await checkLogin(user.subjectIdentifier)),
        amr: ["pwd"],
      });
      return { id: root.observation.userSession.userSessionId, bearer: root.bearer };
    });
  const [actor, target, later] = await Promise.all([issue(), issue(), issue()]);
  const commands = createAdminSessionCommands({ uow: createSourceUnitOfWork(db, { warn() {} }) });
  const context = { actorType: "admin" as const, actorUserId: user.id, principalSessionId: actor.id };
  const revoke = () =>
    commands.revokeSessions({ target: { type: "session", principalSessionId: target.id } }, context, context);
  expect((await revoke()).result.sessions).toEqual({
    excluded: 0,
    userSessionsTerminated: 1,
    clientSessionsTerminated: 0,
  });
  expect((await revoke()).changed).toBe(false);
  expect(await db.$count(auditLogs)).toBe(2);
  await kernel.run(async (sessions) => {
    for (const session of [actor, later])
      expect((await sessions.resolveUserSession(session.bearer)).status).toBe("resolved");
    expect((await sessions.resolveUserSession(target.bearer)).status).toBe("terminated");
  });
});
