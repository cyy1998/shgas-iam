import { expect, test } from "bun:test";
import { createSessionKernel, SessionObservationRequiredError } from "@backend/identity/session-kernel";
import { createSubjectAccessSessionStack, requireSubjectAccessOperation } from "@backend/identity/subject-access";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { captureRejection } from "@iam/test-support/assertions";

const pg = useDrizzlePostgresTestHarness();

test("observations reject copies, serialization, cross-operation and cross-factory use, mutation and closed scopes", async () => {
  const { db } = pg();
  const user = await seedUser(db);
  const options = { db, readSessionTtls: async () => ({ userSessionTtlSeconds: 3600, clientSessionTtlSeconds: 1800 }) };
  const { kernel, operations } = createSubjectAccessSessionStack(options);
  const op = operations.createOperation();
  const sessions = kernel.forOperation(op);
  const root = await sessions.createUserSession({ ...(await op.acquireForLogin(user.subjectIdentifier)), amr: [] });
  expect(root.observation.userSession.amr).toEqual([]);
  expect(root.bearer).not.toContain(root.observation.userSession.userSessionId);
  const opened = await sessions.openClientSession(root.observation, { clientId: "app", protocol: "oidc" });
  if (!opened.value) throw new Error("expected client");
  for (const obs of [root.observation, opened.value]) {
    expect(() => sessions.useObservation({ ...obs })).toThrow(SessionObservationRequiredError);
    expect(() => sessions.useObservation(JSON.parse(JSON.stringify(obs)))).toThrow(SessionObservationRequiredError);
    expect(Reflect.set(obs.userSession, "accessVersion", 2)).toBe(false);
    expect(Object.isFrozen(obs.userSession.amr)).toBe(true);
    const other = createSessionKernel<typeof op>({ ...options, assertOperationActive: requireSubjectAccessOperation });
    expect(() => other.forOperation(op).useObservation(obs)).toThrow(SessionObservationRequiredError);
    await operations.run(async (current) => {
      expect(() => kernel.forOperation(current).useObservation(obs)).toThrow(SessionObservationRequiredError);
      expect(await captureRejection(current.acquireForSession(obs))).toBeInstanceOf(SessionObservationRequiredError);
    });
  }
  const pending = sessions.resolveUserSession(root.bearer);
  op.close();
  expect(await captureRejection(pending)).toBeInstanceOf(Error);
  expect(() => sessions.useObservation(root.observation)).toThrow();
});

test("the root ceiling, original authentication, and issued deadlines survive client reuse", async () => {
  const { db } = pg();
  const user = await seedUser(db);
  const { kernel, operations } = createSubjectAccessSessionStack({
    db,
    readSessionTtls: async () => ({ userSessionTtlSeconds: 60, clientSessionTtlSeconds: 1800 }),
  });
  await operations.run(async (op) => {
    const sessions = kernel.forOperation(op);
    const { observation, bearer } = await sessions.createUserSession({
      ...(await op.acquireForLogin(user.subjectIdentifier)),
      amr: ["pwd"],
    });
    const initial = await sessions.openClientSession(observation, { clientId: "app", protocol: "oidc" });
    if (!initial.value) throw new Error("expected client");
    const lifetime = await sessions.getIssuanceLifetime(initial.value, 300);
    expect(lifetime.expiresAt).toBe(observation.userSession.expiresAt);
    const next = await sessions.reauthenticateObservedUserSession(observation, ["sms"]);
    if (!next.value) throw new Error("expected session");
    expect(next.value.userSession.authTime).toBeGreaterThan(observation.userSession.authTime);
    expect(next.value.userSession.expiresAt).toEqual(observation.userSession.expiresAt);
    const reused = await sessions.openClientSession(next.value, { clientId: "app", protocol: "custom_sso" });
    expect(reused.value?.clientSession.clientSessionId).toBe(initial.value.clientSession.clientSessionId);
    expect(reused.value?.clientSession.expiresAt).toEqual(lifetime.expiresAt);
    await sessions.revokeObservedUserSession(observation);
    expect(await sessions.resolveUserSession(bearer)).toEqual({ status: "terminated" });
    expect((await sessions.resolveClientSessionForUse(initial.value.clientSession)).status).toBe("terminated");
    expect(sessions.useObservation(initial.value).userSession.amr).toEqual(["pwd"]);
  });
});
