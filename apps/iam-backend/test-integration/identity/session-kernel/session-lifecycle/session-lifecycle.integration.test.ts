import { expect, test } from "bun:test";
import { createSessionKernel, SessionObservationRequiredError } from "@backend/identity/session-kernel";
import { createSubjectAccessSessionStack } from "@backend/identity/subject-access";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { captureRejection } from "@iam/test-support/assertions";

const pg = useDrizzlePostgresTestHarness();

test("observations reject copies, serialization, cross-operation and cross-factory use, mutation and closed scopes", async () => {
  const { db } = pg();
  const user = await seedUser(db);
  const options = { db, readSessionTtls: async () => ({ userSessionTtlSeconds: 3600, clientSessionTtlSeconds: 1800 }) };
  const { kernel, checkLogin } = createSubjectAccessSessionStack(options);
  const { sessions, root, pending } = await kernel.run(async (sessions) => {
    const root = await sessions.createUserSession({ ...(await checkLogin(user.subjectIdentifier)), amr: [] });
    expect(root.observation.userSession.amr).toEqual([]);
    expect(root.bearer).not.toContain(root.observation.userSession.userSessionId);
    const opened = await sessions.openClientSession(root.observation, { clientId: "app", protocol: "oidc" });
    const client = opened.value;
    if (!client) throw new Error("expected client");
    const use = async (scope: typeof sessions) => {
      expect(
        await captureRejection(scope.openClientSession(root.observation, { clientId: "app", protocol: "oidc" })),
      ).toBeInstanceOf(SessionObservationRequiredError);
      expect(() => scope.deriveExternalSid(client, "issuer")).toThrow(SessionObservationRequiredError);
    };
    for (const obs of [root.observation, client]) {
      expect(Reflect.set(obs.userSession, "accessVersion", 2)).toBe(false);
      expect(Object.isFrozen(obs.userSession.amr)).toBe(true);
    }
    for (const obs of [{ ...client }, JSON.parse(JSON.stringify(client))]) {
      expect(() => sessions.deriveExternalSid(obs, "issuer")).toThrow(SessionObservationRequiredError);
    }
    for (const obs of [{ ...root.observation }, JSON.parse(JSON.stringify(root.observation))]) {
      expect(await captureRejection(sessions.revokeObservedUserSession(obs))).toBeInstanceOf(
        SessionObservationRequiredError,
      );
    }
    await createSessionKernel(options).run(use);
    await kernel.run(use);
    return { sessions, root, pending: captureRejection(sessions.authenticateRoot(root.bearer)) };
  });
  expect(await pending).toBeInstanceOf(SessionObservationRequiredError);
  expect(await captureRejection(sessions.revokeObservedUserSession(root.observation))).toBeInstanceOf(
    SessionObservationRequiredError,
  );
});

test("the root ceiling, original authentication, and issued deadlines survive client reuse", async () => {
  const { db } = pg();
  const user = await seedUser(db);
  const { kernel, checkLogin } = createSubjectAccessSessionStack({
    db,
    readSessionTtls: async () => ({ userSessionTtlSeconds: 60, clientSessionTtlSeconds: 1800 }),
  });
  await kernel.run(async (sessions) => {
    const { observation, bearer } = await sessions.createUserSession({
      ...(await checkLogin(user.subjectIdentifier)),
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
    expect(initial.value.userSession.amr).toEqual(["pwd"]);
  });
});
