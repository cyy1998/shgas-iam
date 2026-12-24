import { expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { createRefreshTokenStore, issueFamily } from "@backend/identity/refresh-token-family";
import type { SessionKernel, SessionScope } from "@backend/identity/session-kernel";
import {
  createSessionKernel,
  SessionObservationRequiredError,
  type UserSessionObservation,
} from "@backend/identity/session-kernel";
import {
  consumeTransientState,
  digest,
  listSessions,
  saveAccessToken,
  saveTransientState,
} from "@backend/identity/session-kernel/postgres";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import {
  accessTokens,
  authorizationCodes,
  clientSessions,
  loginFailureEvents,
  loginRestrictions,
  protocolTransientStates,
  refreshTokenFamilies,
  refreshTokens,
  userSessions,
  users,
} from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedUser } from "@backend/platform/db/testing/seed";
import { captureRejection } from "@iam/test-support/assertions";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";

const harness = useDrizzlePostgresTestHarness({ client: { onnotice: () => {} } });
const expiresAt = sql`now() + interval '1 hour'`;

async function openSession() {
  const { db } = harness();
  const { id: userId, accessVersion } = await seedUser(db);
  const root = {
    id: randomUUID(),
    userId,
    accessVersion,
    tokenDigest: randomBytes(32),
    authTime: new Date(),
    amr: ["pwd"],
    expiresAt,
  };
  await db.insert(userSessions).values(root);
  const client = {
    id: randomUUID(),
    userId,
    userSessionId: root.id,
    protocol: "oidc" as const,
    clientCode: "client-a",
    expiresAt,
  };
  await db.insert(clientSessions).values(client);
  return { root, client };
}

const issuer = "https://id.example";
const clientCode = "client-a";

async function oidcSession(sessions: SessionScope) {
  const { db } = harness();
  const { id: userId, accessVersion } = await seedUser(db);
  const createRoot = () => sessions.createUserSession({ userId, accessVersion, amr: ["pwd"] });
  async function open(parent: UserSessionObservation, clientId = clientCode) {
    const result = await sessions.openClientSession(parent, { clientId, protocol: "oidc" });
    if (result.status === "missing") throw new Error("Missing root session");
    return result.value;
  }
  const root = await createRoot();
  const observation = await open(root.observation);
  const { userSessionId, clientSessionId } = observation.clientSession;
  const binding = { userSessionId, clientSessionId, protocol: "oidc" as const, clientCode };
  async function grant(refreshFamilyId?: string) {
    const input = { bearer: randomUUID(), clientCode, issuer };
    await saveAccessToken(db, {
      ...binding,
      ...input,
      scope: "openid",
      ttlSeconds: 60,
      refreshFamilyId,
    });
    return input;
  }
  return { db, sessions, createRoot, open, root, observation, binding, grant };
}

async function withOidcSession(
  use: (fixture: Awaited<ReturnType<typeof oidcSession>> & { kernel: SessionKernel }) => Promise<void>,
) {
  const { db } = harness();
  const kernel = createSessionKernel({
    db,
    readSessionTtls: async () => ({ userSessionTtlSeconds: 3600, clientSessionTtlSeconds: 1800 }),
  });
  return kernel.run(async (sessions) => use({ ...(await oidcSession(sessions)), kernel }));
}

test("external SID is stable for one root, client and issuer and stays out of session records", () =>
  withOidcSession(async ({ db, sessions, kernel, root, observation, createRoot, open, grant }) => {
    const sid = sessions.deriveExternalSid(observation, issuer);
    if (!sid) throw new Error("Expected a seeded root session");
    expect(sid).toMatch(/^sid_[\w-]{43}$/u);
    expect(sessions.deriveExternalSid(await open(root.observation), issuer)).toBe(sid);
    const resolved = await sessions.resolveClientSessionForUse(observation.clientSession);
    if (resolved.status !== "resolved") throw new Error("Missing client session");
    expect(sessions.deriveExternalSid(resolved.value, issuer)).toBe(sid);
    const verified = await sessions.verifyOidcAccessTokenForClient(await grant());
    if (!verified) throw new Error("Missing access token");
    expect(sessions.deriveExternalSid(verified.observation, issuer)).toBe(sid);
    await kernel.run(async (other) => {
      expect(() => other.deriveExternalSid(observation, issuer)).toThrow(SessionObservationRequiredError);
    });

    const otherClient = await open(root.observation, "client-b");
    const otherRoot = await createRoot();
    const otherSession = await open(otherRoot.observation);
    const identifiers = [
      sid,
      sessions.deriveExternalSid(observation, "other"),
      sessions.deriveExternalSid(otherClient, issuer),
      sessions.deriveExternalSid(otherSession, issuer),
    ];
    expect(identifiers).not.toContain(null);
    expect(new Set(identifiers).size).toBe(4);

    const logout = await sessions.findLogoutTarget(root.bearer, "root");
    expect(logout?.matchesExternalSid(issuer, clientCode, sid)).toBe(true);
    expect(logout?.matchesExternalSid(issuer, clientCode, "invalid")).toBe(false);
    expect(logout?.matchesExternalSid("other", clientCode, sid)).toBe(false);
    expect(logout?.matchesExternalSid(issuer, "client-b", sid)).toBe(false);
    const otherLogout = await sessions.findLogoutTarget(otherRoot.bearer, "root");
    expect(otherLogout?.matchesExternalSid(issuer, clientCode, sid)).toBe(false);
    const listed = await listSessions(db, { kind: "userSession", offset: 0, limit: 10 });
    expect(listed.records).toHaveLength(2);
    expect(JSON.stringify([root, observation, resolved, verified, logout, listed])).not.toContain("sidSeed");
  }));

test("trusted resume consumes a browser binding once and resolves the digest with normal root checks", () =>
  withOidcSession(async ({ db, sessions, root }) => {
    const key = { kind: "sso_trusted_resume" as const, handleDigest: randomBytes(32), browserDigest: randomBytes(32) };
    const tokenDigest = digest(root.bearer);
    await saveTransientState(db, { ...key, payload: {}, ttlSeconds: 60 });
    expect(await consumeTransientState(db, { ...key, browserDigest: randomBytes(32) })).toBeNull();
    expect(await consumeTransientState(db, key)).not.toBeNull();
    expect(await consumeTransientState(db, key)).toBeNull();
    expect(await sessions.resolveUserSessionByDigest(randomBytes(32))).toEqual({ status: "missing" });
    expect(await sessions.resolveUserSessionByDigest(tokenDigest)).toMatchObject({
      status: "resolved",
      value: { userSession: root.observation.userSession },
    });
    await sessions.revokeObservedUserSession(root.observation);
    expect(await sessions.resolveUserSessionByDigest(tokenDigest)).toEqual({ status: "terminated" });
  }));

test("SID derivation matches the HMAC test vector and refuses legacy sessions without a seed", () =>
  withOidcSession(async ({ db, sessions, root, open, observation }) => {
    const target = eq(userSessions.id, observation.userSession.userSessionId);
    await db
      .update(userSessions)
      .set({ sidSeed: Buffer.alloc(32, 1) })
      .where(target);
    const sid = "sid_4Qxp08nVasFCs7PqjFBsTt-_09HYPWxGEtOJzZBnrVI";
    expect(sessions.deriveExternalSid(await open(root.observation), issuer)).toBe(sid);
    await db.update(userSessions).set({ sidSeed: null }).where(target);
    expect(sessions.deriveExternalSid(await open(root.observation), issuer)).toBeNull();
    const logout = await sessions.findLogoutTarget(root.bearer, "root");
    expect(logout?.matchesExternalSid(issuer, clientCode, sid)).toBe(false);
  }));

test("OIDC verification reuses one prepared statement and scopes access token revocation to client and issuer", () =>
  withOidcSession(async ({ db, kernel, sessions, grant }) => {
    const input = await grant();
    const otherClient = { ...input, clientCode: "other" };
    const otherIssuer = { ...input, issuer: "https://other.example" };
    await db.transaction(async (tx) => {
      await kernel.run(async (scoped) => {
        await tx.execute(sql`SET LOCAL plan_cache_mode = force_generic_plan`);
        const plans = () =>
          tx.execute<{ name: string; uses: number }>(sql`
      SELECT name, generic_plans::int AS uses FROM pg_prepared_statements
      WHERE statement ILIKE 'select %from "access_token" inner join %'
    `);
        expect(await scoped.verifyOidcAccessTokenForClient(input)).toMatchObject({
          token: { issuer, protocol: "oidc" },
        });
        const [first] = await plans();
        if (!first) throw new Error("Expected a prepared access token query");
        expect(await scoped.verifyOidcAccessTokenForClient(otherClient)).toBeNull();
        expect(await scoped.verifyOidcAccessTokenForClient(otherIssuer)).toBeNull();
        expect(await scoped.verifyOidcAccessTokenForClient({ ...input, bearer: randomUUID() })).toBeNull();
        expect([...(await plans())]).toEqual([{ name: first.name, uses: first.uses + 3 }]);
      }, tx);
    });
    expect(await sessions.revokeOidcAccessToken(otherClient)).toBe(false);
    expect(await sessions.revokeOidcAccessToken(otherIssuer)).toBe(false);
    expect(await sessions.verifyOidcAccessTokenForClient(input)).not.toBeNull();
    expect(await sessions.revokeOidcAccessToken(input)).toBe(true);
    expect(await sessions.revokeOidcAccessToken(input)).toBe(false);
    expect(await sessions.verifyOidcAccessTokenForClient(input)).toBeNull();
  }));

test.each([false, true])(
  "OIDC bearer revocation cascades only within its family (already revoked: %s)",
  (alreadyRevoked) =>
    withOidcSession(async ({ db, sessions, binding, grant }) => {
      const store = createRefreshTokenStore({
        db,
        protocol: "oidc",
        gracePayloadSchema: z.object({}),
        metadataSchema: z.object({ issuer: z.string() }),
        unavailable: (outcome, options) => new Error(outcome, options),
      });
      const refreshToken = store.generateBearer();
      const family = await issueFamily(db, { ...binding, refreshToken, ttlSeconds: 600, metadata: { issuer } });
      if (family.kind !== "issued") throw new Error("Missing refresh family");
      const first = await grant(family.familyId);
      const second = await grant(family.familyId);
      const unrelated = await grant();
      expect(await store.revokeByBearer(refreshToken, "other", issuer)).toBe(false);
      expect(await store.revokeByBearer(refreshToken, clientCode, "other")).toBe(false);
      expect(await store.revokeByBearer(store.generateBearer(), clientCode, issuer)).toBe(false);
      expect(await store.inspect(refreshToken, clientCode)).toMatchObject({
        kind: "active",
        family: { createdAt: expect.any(Date) },
      });
      expect(await sessions.verifyOidcAccessTokenForClient(first)).not.toBeNull();
      if (alreadyRevoked) {
        await store.revokeFamily(family.familyId);
        expect(await sessions.verifyOidcAccessTokenForClient(first)).toBeNull();
      }
      expect(await store.revokeByBearer(refreshToken, clientCode, issuer)).toBe(true);
      expect(await store.revokeByBearer(refreshToken, clientCode, issuer)).toBe(false);
      expect(await store.inspect(refreshToken, clientCode)).toEqual({ kind: "family_revoked" });
      const tokens = await db.select().from(accessTokens).where(eq(accessTokens.refreshFamilyId, family.familyId));
      expect(tokens.map((token) => token.revokedAt)).toEqual([expect.any(Date), expect.any(Date)]);
      expect(await sessions.verifyOidcAccessTokenForClient(first)).toBeNull();
      expect(await sessions.verifyOidcAccessTokenForClient(second)).toBeNull();
      expect(await sessions.verifyOidcAccessTokenForClient(unrelated)).not.toBeNull();
    }),
);

test("a session requires an account and a 32-byte digest, and revocation releases its client slot", async () => {
  const { db } = harness();
  const { root, client } = await openSession();
  const account = await db.query.users.findFirst({ where: { id: root.userId }, with: { userSessions: true } });
  expect(account?.userSessions[0]?.tokenDigest).toEqual(root.tokenDigest);

  const invalidDigest = await captureRejection(
    db.insert(userSessions).values({ ...root, id: randomUUID(), tokenDigest: randomBytes(31) }),
  );
  expect(extractPostgresError(invalidDigest)).toEqual({
    code: "23514",
    constraint: "user_session_token_digest_length_check",
  });
  const replacement = { ...client, id: randomUUID() };
  const duplicate = await captureRejection(db.insert(clientSessions).values(replacement));
  expect(extractPostgresError(duplicate)).toEqual({ code: "23505", constraint: "client_session_active_slot_uq" });
  await db.update(clientSessions).set({ revokedAt: sql`now()` }).where(eq(clientSessions.id, client.id));
  await db.insert(clientSessions).values(replacement);

  await db.delete(users).where(eq(users.id, root.userId));
  expect(await db.select().from(clientSessions)).toHaveLength(0);
  expect(await db.select().from(userSessions)).toHaveLength(0);
  const orphan = await captureRejection(db.insert(userSessions).values(root));
  expect(extractPostgresError(orphan)?.code).toBe("23503");
});

test("a refresh generation is unique and family cleanup preserves a consumed code without its family link", async () => {
  const { db } = harness();
  const { client } = await openSession();
  const { id: clientSessionId, userSessionId, clientCode, protocol } = client;
  const binding = { clientSessionId, userSessionId, clientCode, protocol, expiresAt };
  const familyId = randomUUID();
  const currentTokenDigest = randomBytes(32);
  await db
    .insert(refreshTokenFamilies)
    .values({ ...binding, id: familyId, currentTokenDigest, replayRetentionExpiresAt: expiresAt });
  const token = { familyId, generation: 1, clientCode, expiresAt };
  await db.insert(refreshTokens).values({ ...token, tokenDigest: currentTokenDigest });
  const duplicate = await captureRejection(db.insert(refreshTokens).values({ ...token, tokenDigest: randomBytes(32) }));
  expect(extractPostgresError(duplicate)).toEqual({ code: "23505", constraint: "refresh_token_family_generation_uq" });

  const issuedTokenDigest = randomBytes(32);
  await db.insert(accessTokens).values({
    ...binding,
    tokenDigest: issuedTokenDigest,
    tokenId: randomUUID(),
    refreshFamilyId: familyId,
    issuer: "https://id.example",
    scope: "openid",
  });
  const code = {
    ...binding,
    codeDigest: randomBytes(32),
    payload: {},
    issuedTokenDigest,
    issuedRefreshFamilyId: familyId,
  };
  const unconsumed = await captureRejection(db.insert(authorizationCodes).values(code));
  expect(extractPostgresError(unconsumed)).toEqual({ code: "23514", constraint: "authorization_code_consumed_check" });
  await db.insert(authorizationCodes).values({ ...code, consumedAt: sql`now()` });
  await db.delete(refreshTokenFamilies).where(eq(refreshTokenFamilies.id, familyId));
  expect(await db.select().from(refreshTokens)).toHaveLength(0);
  expect(await db.select().from(accessTokens)).toHaveLength(0);
  expect(await db.select().from(authorizationCodes)).toMatchObject([
    { issuedTokenDigest, issuedRefreshFamilyId: null },
  ]);
});

test("reset clears independent protocol state, login restrictions and the failure event sequence", async () => {
  const { db, reset } = harness();
  const { id: userId } = await seedUser(db);
  await db.insert(loginFailureEvents).values({ userId, expiresAt });
  await db.insert(loginRestrictions).values({ userId, triggerMethod: "password", restrictedUntil: expiresAt });
  await db.insert(protocolTransientStates).values({
    kind: "oidc_logout",
    handleDigest: randomBytes(32),
    browserDigest: randomBytes(32),
    payload: {},
    expiresAt,
  });

  await reset();
  expect(await db.select().from(protocolTransientStates)).toHaveLength(0);
  expect(await db.select().from(loginRestrictions)).toHaveLength(0);
  expect(await db.select().from(loginFailureEvents)).toHaveLength(0);
  const next = await seedUser(db);
  const [event] = await db.insert(loginFailureEvents).values({ userId: next.id, expiresAt }).returning();
  expect(event?.id).toBe(1n);
});
