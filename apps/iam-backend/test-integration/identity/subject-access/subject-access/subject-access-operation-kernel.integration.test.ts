import { expect, mock, test } from "bun:test";
import { createUserSessionAuthenticationAdapter } from "@backend/identity/authentication/login";
import {
  createSessionKernel,
  SessionObservationRequiredError,
  type SessionScope,
} from "@backend/identity/session-kernel";
import {
  createSubjectAccessSessionStack,
  createSubjectProjection,
  SubjectAccessDisabledError,
} from "@backend/identity/subject-access";
import { userSessions, users } from "@backend/platform/db/schema/public";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { SubjectClaim, UserStatus } from "@iam/contracts-core";
import { SUBJECT_CLAIM_CATALOG } from "@iam/contracts-core/subject-projection";
import { captureRejection } from "@iam/test-support/assertions";
import { eq, sql } from "drizzle-orm";

const getPg = useDrizzlePostgresTestHarness();
async function fixture() {
  const { db } = getPg();
  const user = await seedUser(db);
  const options = { db, readSessionTtls: async () => ({ userSessionTtlSeconds: 3600, clientSessionTtlSeconds: 1800 }) };
  const { kernel, checkLogin } = createSubjectAccessSessionStack(options);
  const issue = (identifier: string) =>
    kernel.run(async (sessions) => sessions.createUserSession({ ...(await checkLogin(identifier)), amr: ["pwd"] }));
  const root = await issue(user.subjectIdentifier);
  const input = {
    subjectIdentifier: user.subjectIdentifier,
    clientCode: "app",
    selection: { catalogVersion: SUBJECT_CLAIM_CATALOG.version, optionalClaims: [SubjectClaim.ProfileUsername] },
  } as const;
  const read = mock(async (subjectIdentifier: string) => ({
    subjectIdentifier,
    sourceVersion: "1",
    profile: { username: user.username, name: "Test", phone: null },
    employments: [],
  }));
  return { db, user, kernel, checkLogin, root, options, issue, input, read };
}

test("an in-flight permission remains valid while subsequent reads observe disable and re-enable immediately", async () => {
  const { db, user, kernel, checkLogin, root, input, read } = await fixture();
  const resolve = () => kernel.run((sessions) => sessions.authenticateRoot(root.bearer));
  await kernel.run(async (sessions) => {
    const current = await sessions.authenticateRoot(root.bearer);
    if (current.status !== "resolved") throw new Error("Missing root");
    const projection = createSubjectProjection(sessions, { read });
    await db
      .update(users)
      .set({ status: UserStatus.Disable, accessVersion: sql`${users.accessVersion}+1` })
      .where(eq(users.id, user.id));
    expect(await resolve()).toEqual({ status: "user_disabled" });
    expect(await projection.resolve(input, current.value.subject)).toEqual({
      subjectIdentifier: user.subjectIdentifier,
      username: user.username,
    });
  });
  await db.update(users).set({ status: UserStatus.Enable }).where(eq(users.id, user.id));
  expect(await resolve()).toEqual({ status: "version_stale" });
  expect(await checkLogin(user.subjectIdentifier)).toEqual({
    userId: user.id,
    subjectIdentifier: user.subjectIdentifier,
    accessVersion: 2,
  });
});

test("a read-only root does not select a subject and only this operation's verified subject can read facts", async () => {
  const { db, kernel, options, root, issue, input, read } = await fixture();
  const other = await seedUser(db);
  const previous = await issue(other.subjectIdentifier);
  const { projection, subject } = await kernel.run(async (sessions) => {
    const inspected = await sessions.resolveUserSession(previous.bearer);
    if (inspected.status !== "resolved") throw new Error("Missing previous root");
    expect(inspected.value).not.toHaveProperty("subject");
    const result = await sessions.authenticateRoot(root.bearer);
    if (result.status !== "resolved") throw new Error("Missing current root");
    const { subject } = result.value;
    expect(Object.isFrozen(subject)).toBe(true);
    const opened = await sessions.openClientSession(result.value, { clientId: "app", protocol: "oidc" });
    if (!opened.value) throw new Error("Missing client");
    const client = await sessions.authenticateClient(opened.value.clientSession);
    if (client.status !== "resolved") throw new Error("Missing client");
    expect(client.value.subject).toBe(subject);
    const projection = createSubjectProjection(sessions, { read });
    expect(await captureRejection(sessions.authenticateRoot(previous.bearer))).toBeInstanceOf(
      SubjectAccessDisabledError,
    );
    expect(
      await captureRejection(projection.resolve({ ...input, subjectIdentifier: other.subjectIdentifier }, subject)),
    ).toBeInstanceOf(SubjectAccessDisabledError);
    for (const copy of [{ ...subject }, JSON.parse(JSON.stringify(subject)), inspected.value.userSession]) {
      expect(await captureRejection(projection.resolve(input, copy))).toBeInstanceOf(SessionObservationRequiredError);
    }
    const checkForeign = async (scope: SessionScope) => {
      const own = await scope.authenticateRoot(root.bearer);
      if (own.status !== "resolved") throw new Error("Missing root");
      expect(await captureRejection(createSubjectProjection(scope, { read }).resolve(input, subject))).toBeInstanceOf(
        SessionObservationRequiredError,
      );
    };
    await kernel.run(checkForeign);
    await createSessionKernel(options).run(checkForeign);
    expect(read).not.toHaveBeenCalled();
    await sessions.revokeObservedUserSession(inspected.value);
    expect((await sessions.resolveUserSession(previous.bearer)).status).toBe("terminated");
    expect((await projection.resolve(input, subject)).subjectIdentifier).toBe(input.subjectIdentifier);
    return { projection, subject };
  });
  expect(await captureRejection(projection.resolve(input, subject))).toBeInstanceOf(SessionObservationRequiredError);
  expect(read).toHaveBeenCalledTimes(1);
});

test.each(["disabled", "stale"])("session issuance rechecks a %s login after the QR claim", async (change) => {
  const { db, kernel, checkLogin, user, root } = await fixture();
  const adapter = createUserSessionAuthenticationAdapter(kernel, checkLogin);
  const beforeDelivery = mock(async () => {});
  const claim = mock(async () => {
    await db
      .update(users)
      .set(change === "disabled" ? { status: UserStatus.Disable } : { accessVersion: sql`${users.accessVersion}+1` })
      .where(eq(users.id, user.id));
    return true;
  });
  const result = adapter.createClaimedPrincipalSession(
    user.subjectIdentifier,
    { amr: ["wechat"] },
    claim,
    beforeDelivery,
  );
  expect(await captureRejection(result)).toBeInstanceOf(SubjectAccessDisabledError);
  expect(claim).toHaveBeenCalledTimes(1);
  expect(beforeDelivery).not.toHaveBeenCalled();
  expect(await db.select({ id: userSessions.id }).from(userSessions)).toEqual([
    { id: root.observation.userSession.userSessionId },
  ]);
});

test("a failed callback closes the subject even when a reader escaped", async () => {
  const { kernel, root, input, read } = await fixture();
  const failure = new Error("delivery failed");
  let retry: (() => Promise<unknown>) | undefined;
  const result = kernel.run(async (sessions) => {
    const current = await sessions.authenticateRoot(root.bearer);
    if (current.status !== "resolved") throw new Error("Missing root");
    const projection = createSubjectProjection(sessions, { read });
    retry = () => projection.resolve(input, current.value.subject);
    await retry();
    throw failure;
  });
  expect(await captureRejection(result)).toBe(failure);
  if (!retry) throw new Error("Missing retry");
  expect(await captureRejection(retry())).toBeInstanceOf(SessionObservationRequiredError);
  expect(read).toHaveBeenCalledTimes(1);
});
