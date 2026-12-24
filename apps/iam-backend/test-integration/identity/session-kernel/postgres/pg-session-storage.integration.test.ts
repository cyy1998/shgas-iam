import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createCodeExchange } from "@backend/identity/refresh-token-family";
import {
  inspect,
  issueFamily,
  revokeFamily,
  revokeOnReplay,
  rotateOrClaimGrace,
} from "@backend/identity/refresh-token-family/postgres-store";
import {
  cleanupExpiredSessionStorage,
  clearAllSessionsAndTokens,
  consumeTransientState,
  createUserSession,
  digest,
  exchangeAuthorizationCode,
  listSessions,
  openClientSession,
  readAuthorizationCode,
  readTransientState,
  reauthenticateUserSession,
  recordOidcIssuer,
  renewClientSession,
  resolveClientSessionForUse,
  resolveUserSessionByBearer,
  resolveUserSessionById,
  revokeAccessTokenByDigest,
  revokeClientSession,
  revokeClientSessionsByClientCode,
  revokeUserSession,
  revokeUserSessionsExcept,
  saveAccessToken,
  saveAuthorizationCode,
  saveTransientState,
  verifyAccessToken,
} from "@backend/identity/session-kernel/postgres";
import { createSourceUnitOfWork, type SqlSession } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import {
  accessTokens,
  auditLogs,
  authorizationCodes,
  clientSessions,
  loginFailureEvents,
  loginRestrictions,
  oidcBackchannelLogoutDeliveries,
  oidcClientSessionIssuers,
  protocolTransientStates,
  refreshTokenFamilies,
  refreshTokens,
  userSessions,
  users,
} from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedUser } from "@backend/platform/db/testing/seed";
import { UserStatus } from "@iam/contracts-core";
import { captureRejection, releaseTogether } from "@iam/test-support/assertions";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";

let statements = 0;
const harness = useDrizzlePostgresTestHarness({
  client: {
    max: 50,
    onnotice: () => {},
    debug: () => {
      statements++;
    },
  },
});
const issuer = "https://issuer.example";
const oidc = { clientCode: "client-a", protocol: "oidc" as const };
const origin = { ip: "192.0.2.3", userAgent: "client" };
const yesterday = sql`now() - interval '1 day'`;
const expired = sql`now() - interval '1 minute'`;

async function session(userId?: number) {
  const { db } = harness();
  const id = userId ?? (await seedUser(db)).id;
  const root = await createUserSession(db, { userId: id, amr: ["pwd"], origin, ttlSeconds: 3600 });
  if (!root) throw new Error("Expected an enabled account");
  const userSessionId = root.record.userSessionId;
  const opened = await openClientSession(db, { ...oidc, userSessionId, ttlSeconds: 600 });
  if (!opened) throw new Error("Expected a live session");
  const binding = { ...oidc, userSessionId, clientSessionId: opened.record.clientSessionId };
  return { root, client: opened.record, binding, userId: id };
}

function grant() {
  return { bearer: randomUUID(), protocol: oidc.protocol, issuer, scope: "openid", ttlSeconds: 300 };
}

async function familySession() {
  const { db } = harness();
  const current = await session();
  const refreshToken = randomUUID();
  const issued = await issueFamily(db, {
    ...current.binding,
    refreshToken,
    ttlSeconds: 500,
    metadata: { scope: "openid", issuer },
  });
  if (issued.kind !== "issued") throw new Error("Expected a refresh family");
  return { ...current, refreshToken, familyId: issued.familyId, familyExpiresAt: issued.expiresAt };
}

function rotation(initial: { familyId: string; refreshToken: string }, fingerprint = "request") {
  const access = grant();
  const newRefreshToken = randomUUID();
  return {
    oldRefreshToken: initial.refreshToken,
    newRefreshToken,
    familyId: initial.familyId,
    clientCode: oidc.clientCode,
    access,
    clientTtlSeconds: 1200,
    refreshTtlSeconds: 900,
    graceWindowMs: 5000,
    graceFingerprint: fingerprint,
    gracePayload: { access_token: access.bearer, refresh_token: newRefreshToken },
    gracePayloadSchema: z.object({ access_token: z.string(), refresh_token: z.string() }),
  };
}

test("session digests, reauthentication, slot reuse and lease renewal preserve identity and absolute expiry", async () => {
  const { db } = harness();
  const { root, client, binding } = await session();
  const { userSessionId } = binding;
  expect(root.bearer).toMatch(/^us_[A-Za-z0-9_-]{43}$/u);
  expect(root.record).toMatchObject({ origin, amr: ["pwd"], accessVersion: 1 });
  expect(root.record.expiresAt.getTime() - root.record.createdAt.getTime()).toBe(3600000);
  expect(await db.select({ digest: userSessions.tokenDigest }).from(userSessions)).toEqual([
    { digest: digest(root.bearer) },
  ]);
  expect(await resolveUserSessionByBearer(db, root.bearer)).toMatchObject({ status: "resolved", value: root.record });
  expect(await resolveUserSessionById(db, randomUUID())).toEqual({ status: "missing" });
  const reauth = await db.transaction(async (tx) => {
    const first = await reauthenticateUserSession(tx, userSessionId, ["pwd", "sms"]);
    const second = await reauthenticateUserSession(tx, userSessionId, ["sms"]);
    if (!first || !second) throw new Error("Expected reauthentication");
    expect(second.record.authTime.getTime()).toBeGreaterThan(first.record.authTime.getTime());
    expect(second.observedAt).toBe(first.observedAt);
    return second.record;
  });
  expect(reauth).toMatchObject({ amr: ["sms"], expiresAt: root.record.expiresAt });
  expect(await resolveClientSessionForUse(db, binding)).toMatchObject({
    status: "resolved",
    value: { userSession: reauth, clientSession: client },
  });
  expect(await resolveClientSessionForUse(db, { ...binding, clientCode: "other" })).toEqual({ status: "mismatch" });
  const reused = await openClientSession(db, { ...binding, protocol: "custom_sso", ttlSeconds: 10 });
  expect(reused).toMatchObject({
    kind: "reused",
    record: { clientSessionId: client.clientSessionId, protocol: "custom_sso", expiresAt: client.expiresAt },
  });
  const before = await db.execute(sql`SELECT ctid FROM client_session`);
  expect((await renewClientSession(db, { ...binding, ttlSeconds: 1 }))?.expiresAt).toEqual(client.expiresAt);
  expect(await db.execute(sql`SELECT ctid FROM client_session`)).toEqual(before);
  expect((await renewClientSession(db, { ...binding, ttlSeconds: 7200 }))?.expiresAt).toEqual(root.record.expiresAt);
  await db.update(clientSessions).set({ createdAt: yesterday, expiresAt: expired });
  expect(await resolveClientSessionForUse(db, binding)).toEqual({ status: "expired" });
  expect(await renewClientSession(db, { ...binding, ttlSeconds: 120 })).toBeNull();
  const next = await openClientSession(db, { ...binding, ttlSeconds: 100 });
  expect(next?.kind).toBe("created");
  expect(next?.record.clientSessionId).not.toBe(client.clientSessionId);
  const [old] = await db.select().from(clientSessions).where(eq(clientSessions.id, binding.clientSessionId));
  expect(old?.revokedAt).toEqual(old?.expiresAt);
  await db.update(userSessions).set({ createdAt: yesterday, expiresAt: expired });
  expect(await resolveUserSessionById(db, userSessionId)).toEqual({ status: "expired" });
  expect(await reauthenticateUserSession(db, userSessionId, [])).toBeNull();
});

test("concurrent first opens converge on one client slot", async () => {
  const { db } = harness();
  const { binding } = await session();
  const opened = await releaseTogether(
    Array.from({ length: 16 }, () => () => openClientSession(db, { ...binding, clientCode: "new", ttlSeconds: 90 })),
  );
  expect(opened.filter((row) => row?.kind === "created")).toHaveLength(1);
  expect(opened.filter((row) => row?.kind === "reused")).toHaveLength(15);
  expect(new Set(opened.map((row) => row?.record.clientSessionId)).size).toBe(1);
});

test("token verification checks the full binding, optional family, issuer and each independent revocation", async () => {
  const { db } = harness();
  const { binding, familyId, familyExpiresAt, client } = await familySession();
  const plain = grant();
  const linked = grant();
  const token = await saveAccessToken(db, { ...binding, ...plain, ttlSeconds: 3600 });
  const attached = await saveAccessToken(db, { ...binding, ...linked, ttlSeconds: 3600, refreshFamilyId: familyId });
  expect(token.expiresAt).toEqual(client.expiresAt);
  expect(attached.expiresAt).toEqual(familyExpiresAt);
  expect(token.tokenDigest).toEqual(digest(plain.bearer));
  expect(
    await verifyAccessToken(db, { ...plain, expectedClientCode: binding.clientCode, expectedIssuer: issuer }),
  ).toMatchObject({
    token: { tokenId: token.tokenId, issuer, scope: "openid" },
    clientSession: { clientSessionId: binding.clientSessionId },
  });
  expect(await verifyAccessToken(db, { ...plain, expectedClientCode: "wrong" })).toBeNull();
  expect(await verifyAccessToken(db, { ...plain, expectedIssuer: "wrong" })).toBeNull();
  expect(await verifyAccessToken(db, { ...plain, protocol: "custom_sso" })).toBeNull();
  expect(await revokeAccessTokenByDigest(db, token.tokenDigest, "wrong")).toBe(false);
  const start = statements;
  expect(await verifyAccessToken(db, linked)).not.toBeNull();
  expect(statements - start).toBe(1);
  expect(await revokeFamily(db, familyId)).toBe(true);
  expect(await verifyAccessToken(db, linked)).toBeNull();
  expect(await verifyAccessToken(db, plain)).not.toBeNull();
  expect(await revokeAccessTokenByDigest(db, token.tokenDigest, issuer)).toBe(true);
  expect(await verifyAccessToken(db, plain)).toBeNull();
  const custom = { ...binding, bearer: randomUUID(), protocol: "custom_sso" as const, ttlSeconds: 30 };
  await saveAccessToken(db, custom);
  expect(await verifyAccessToken(db, custom)).not.toBeNull();
  expect(await revokeClientSession(db, binding.clientSessionId)).toEqual({ clientSessionsTerminated: 1 });
  expect(await verifyAccessToken(db, custom)).toBeNull();
  expect(await revokeClientSession(db, binding.clientSessionId)).toEqual({ clientSessionsTerminated: 0 });
});

test("expiry of the access token, family, client or root independently blocks a live credential", async () => {
  const { db } = harness();
  const { binding, familyId } = await familySession();
  const access = grant();
  await saveAccessToken(db, { ...binding, ...access, refreshFamilyId: familyId });
  const rollback = new Error("restore live credential");
  const expirations = [
    (tx: SqlSession) => tx.update(accessTokens).set({ issuedAt: yesterday, expiresAt: expired }),
    (tx: SqlSession) => tx.update(refreshTokenFamilies).set({ createdAt: yesterday, expiresAt: expired }),
    (tx: SqlSession) => tx.update(clientSessions).set({ createdAt: yesterday, expiresAt: expired }),
    (tx: SqlSession) => tx.update(userSessions).set({ createdAt: yesterday, expiresAt: expired }),
    (tx: SqlSession) => tx.update(userSessions).set({ revokedAt: sql`now()` }),
  ];
  for (const expire of expirations) {
    expect(await verifyAccessToken(db, access)).not.toBeNull();
    expect(
      await captureRejection(
        db.transaction(async (tx) => {
          await expire(tx);
          expect(await verifyAccessToken(tx, access)).toBeNull();
          throw rollback;
        }),
      ),
    ).toBe(rollback);
  }
});

test("account changes immediately invalidate reads, writes and paginated inventories at both levels", async () => {
  const { db } = harness();
  const current = await familySession();
  const { binding, userId, root, familyId } = current;
  const access = grant();
  await saveAccessToken(db, { ...binding, ...access, refreshFamilyId: familyId });
  await session(userId);
  await session();
  for (const kind of ["userSession", "clientSession"] as const) {
    const query = { kind, offset: 0, limit: 1, userId, subjectIdentifier: root.record.subjectIdentifier };
    const first = await listSessions(db, query);
    expect(first.total).toBe(2);
    expect(first.records).toHaveLength(1);
    expect((await listSessions(db, { ...query, offset: 1 })).records).not.toEqual(first.records);
    expect(await listSessions(db, { ...query, offset: 2 })).toEqual({ total: 2, records: [] });
    expect((await listSessions(db, { ...query, userSessionId: binding.userSessionId })).total).toBe(1);
  }
  for (const patch of [{ status: UserStatus.Disable }, { status: UserStatus.Enable, isDelete: true }]) {
    await db.update(users).set(patch).where(eq(users.id, userId));
    expect(await verifyAccessToken(db, access)).toBeNull();
    expect(await resolveUserSessionByBearer(db, root.bearer)).toEqual({ status: "user_disabled" });
    expect(await createUserSession(db, { userId, amr: [], ttlSeconds: 30 })).toBeNull();
    expect((await rotateOrClaimGrace(db, rotation(current))).kind).toBe("expired");
    expect((await listSessions(db, { kind: "userSession", offset: 0, limit: 10, userId })).total).toBe(0);
  }
  await db.update(users).set({ isDelete: false }).where(eq(users.id, userId));
  expect(await verifyAccessToken(db, access)).not.toBeNull();
  await db
    .update(users)
    .set({ accessVersion: sql`${users.accessVersion}+1` })
    .where(eq(users.id, userId));
  expect(await verifyAccessToken(db, access)).toBeNull();
  expect(await resolveUserSessionById(db, binding.userSessionId)).toEqual({ status: "version_stale" });
  expect(await resolveClientSessionForUse(db, binding)).toEqual({ status: "version_stale" });
  expect(await renewClientSession(db, { ...binding, ttlSeconds: 900 })).toBeNull();
  expect(await openClientSession(db, { ...binding, ttlSeconds: 900 })).toBeNull();
  expect((await rotateOrClaimGrace(db, rotation(current))).kind).toBe("expired");
  for (const kind of ["userSession", "clientSession"] as const) {
    expect(await listSessions(db, { kind, offset: 0, limit: 1, userId })).toEqual({ total: 0, records: [] });
    expect((await listSessions(db, { kind, offset: 0, limit: 1 })).total).toBe(1);
  }
});

test("admin self-reset excludes the current session and revokes all other active children once", async () => {
  const { db } = harness();
  const self = await session();
  const another = await session(self.userId);
  const other = await session();
  await openClientSession(db, { ...another.binding, clientCode: "second", ttlSeconds: 30 });
  const totals = await revokeUserSessionsExcept(db, self.userId, self.binding.userSessionId, "password_reset");
  expect(totals).toEqual({ userSessionsTerminated: 1, clientSessionsTerminated: 2 });
  expect(await resolveUserSessionByBearer(db, another.root.bearer)).toEqual({ status: "terminated" });
  expect((await resolveClientSessionForUse(db, self.binding)).status).toBe("resolved");
  expect((await resolveClientSessionForUse(db, other.binding)).status).toBe("resolved");
  expect(await revokeClientSessionsByClientCode(db, oidc.clientCode)).toEqual({ clientSessionsTerminated: 2 });
  expect(await resolveClientSessionForUse(db, self.binding)).toEqual({ status: "terminated" });
  expect(await revokeUserSession(db, self.binding.userSessionId)).toEqual({
    userSessionsTerminated: 1,
    clientSessionsTerminated: 0,
  });
  expect(await revokeUserSession(db, self.binding.userSessionId)).toEqual({
    userSessionsTerminated: 0,
    clientSessionsTerminated: 0,
  });
});

for (const mixed of [false, true]) {
  test(`50 concurrent rotations, ${mixed ? "split" : "identical"} fingerprints, commit exactly one response`, async () => {
    const { db } = harness();
    const initial = await familySession();
    const attempts = Array.from({ length: 50 }, (_, index) => rotation(initial, mixed && index % 2 ? "other" : "same"));
    const results = await releaseTogether(attempts.map((input) => () => rotateOrClaimGrace(db, input)));
    const winners = results.filter((row) => row.kind === "rotated");
    const hits = results.filter((row) => row.kind === "grace_hit");
    expect(winners).toHaveLength(1);
    expect(hits).toHaveLength(mixed ? 24 : 49);
    expect(results.filter((row) => row.kind === "grace_conflict")).toHaveLength(mixed ? 25 : 0);
    const winner = winners[0];
    if (!winner) throw new Error("No winning rotation");
    for (const retry of hits) expect(retry.payload).toEqual(winner.payload);
    expect(await db.$count(refreshTokens)).toBe(2);
    expect(await db.$count(accessTokens)).toBe(1);
    const [family] = await db.select().from(refreshTokenFamilies);
    expect(family).toMatchObject({ currentGeneration: 2, status: "active" });
    expect(family?.graceSealedPayload).toBeTruthy();
    const stored = JSON.stringify([
      family,
      await db.select().from(refreshTokens),
      await db.select().from(accessTokens),
    ]);
    for (const secret of [initial.refreshToken, winner.payload.refresh_token, winner.payload.access_token]) {
      expect(stored).not.toContain(secret);
    }
    const before = await resolveClientSessionForUse(db, initial.binding);
    expect(before.value?.clientSession.expiresAt.getTime()).toBeGreaterThan(initial.client.expiresAt.getTime());
    const retry = rotation(initial, family?.graceFingerprint ?? "");
    expect(await rotateOrClaimGrace(db, { ...retry, clientTtlSeconds: 3500 })).toMatchObject({
      kind: "grace_hit",
      payload: winner.payload,
    });
    expect(await resolveClientSessionForUse(db, initial.binding)).toMatchObject({
      status: "resolved",
      value: before.value,
    });
  });
}

test("100 consecutive rotations retain generation one as a replay detector and invalidate every issued bearer", async () => {
  const { db } = harness();
  const initial = await familySession();
  let refreshToken = initial.refreshToken;
  const issued: ReturnType<typeof grant>[] = [];
  for (let i = 1; i <= 100; i++) {
    const input = rotation({ ...initial, refreshToken });
    expect(await rotateOrClaimGrace(db, input)).toMatchObject({ kind: "rotated", generation: i + 1 });
    issued.push(input.access);
    refreshToken = input.newRefreshToken;
  }
  expect((await inspect(db, initial.refreshToken, oidc.clientCode)).kind).toBe("replayed");
  expect((await inspect(db, refreshToken, oidc.clientCode)).kind).toBe("active");
  const verifyAll = () => Promise.all(issued.map((access) => verifyAccessToken(db, access)));
  expect((await verifyAll()).filter(Boolean)).toHaveLength(100);
  expect((await rotateOrClaimGrace(db, rotation(initial))).kind).toBe("replayed");
  expect((await inspect(db, refreshToken, oidc.clientCode)).kind).toBe("family_revoked");
  expect(await verifyAll()).toEqual(Array(100).fill(null));
  expect(await db.$count(accessTokens)).toBe(100);
  expect(await db.select().from(refreshTokenFamilies)).toMatchObject([
    {
      status: "revoked",
      currentGeneration: 101,
      graceFingerprint: null,
      graceUntil: null,
      graceSealedPayload: null,
    },
  ]);
}, 30000);

test("replay revocation respects client, generation and the exact grace deadline", async () => {
  const { db } = harness();
  const initial = await familySession();
  const token = initial.refreshToken;
  expect((await inspect(db, randomUUID(), oidc.clientCode)).kind).toBe("missing");
  expect((await revokeOnReplay(db, token, "wrong")).kind).toBe("mismatch");
  expect((await revokeOnReplay(db, token, oidc.clientCode)).kind).toBe("active");
  const request = rotation(initial);
  expect((await rotateOrClaimGrace(db, request)).kind).toBe("rotated");
  expect((await revokeOnReplay(db, token, oidc.clientCode)).kind).toBe("grace_eligible");
  expect(await verifyAccessToken(db, request.access)).not.toBeNull();
  await db.update(refreshTokenFamilies).set({ graceUntil: sql`now()` });
  expect((await revokeOnReplay(db, token, oidc.clientCode)).kind).toBe("revoked");
  expect(await verifyAccessToken(db, request.access)).toBeNull();
  const second = await familySession();
  const disabled = { ...rotation(second), graceWindowMs: 0 };
  expect((await rotateOrClaimGrace(db, disabled)).kind).toBe("rotated");
  expect((await rotateOrClaimGrace(db, disabled)).kind).toBe("replayed");
});

test("a failed rotation rolls back the lease, token use, generation and both replacement tokens", async () => {
  const { db } = harness();
  const initial = await familySession();
  const request = rotation(initial);
  await saveAccessToken(db, { ...initial.binding, ...request.access });
  expect(extractPostgresError(await captureRejection(rotateOrClaimGrace(db, request)))?.code).toBe("23505");
  expect((await inspect(db, initial.refreshToken, oidc.clientCode)).kind).toBe("active");
  expect(await db.$count(refreshTokens)).toBe(1);
  expect(await db.$count(accessTokens)).toBe(1);
  expect(await resolveClientSessionForUse(db, initial.binding)).toMatchObject({
    status: "resolved",
    value: { clientSession: initial.client },
  });
  expect((await rotateOrClaimGrace(db, rotation(initial))).kind).toBe("rotated");
});

test("refresh, verification and revocation race committed and aborted source commands without deadlocks or orphan writes", async () => {
  const { db } = harness();
  const unit = createSourceUnitOfWork(db, { warn: () => {} });
  const abort = new Error("aborted command");
  const initial = await familySession();
  const { userId, binding } = initial;
  const first = grant();
  await saveAccessToken(db, { ...binding, ...first, refreshFamilyId: initial.familyId });
  const audit = {
    action: "session-reset",
    actorType: "user",
    targetType: "user",
    targetId: userId,
    sourceApp: "admin",
    outcome: "success",
    details: {},
  };
  async function command(rollback: boolean) {
    await unit.transaction(async ({ db: tx }) => {
      await tx
        .update(users)
        .set({ accessVersion: sql`${users.accessVersion}+1` })
        .where(eq(users.id, userId));
      await revokeUserSessionsExcept(tx, userId);
      await tx.insert(auditLogs).values(audit);
      if (rollback) throw abort;
    });
  }
  expect(await captureRejection(command(true))).toBe(abort);
  expect(await verifyAccessToken(db, first)).not.toBeNull();
  expect(await db.$count(auditLogs)).toBe(0);
  const operations: Array<() => Promise<unknown>> = [];
  for (let i = 0; i < 8; i++) {
    operations.push(
      () => rotateOrClaimGrace(db, rotation(initial)),
      () => verifyAccessToken(db, first),
      async () => {
        expect(await captureRejection(command(true))).toBe(abort);
      },
      () => revokeClientSession(db, binding.clientSessionId),
      () => revokeUserSession(db, binding.userSessionId),
    );
  }
  operations.push(() => command(false));
  const outcomes = await releaseTogether(operations);
  const rotations = outcomes.filter(
    (row) => row && typeof row === "object" && "kind" in row && row.kind === "rotated",
  ).length;
  expect(rotations).toBeLessThanOrEqual(1);
  expect(await db.$count(refreshTokens)).toBe(1 + rotations);
  expect(await db.$count(accessTokens)).toBe(1 + rotations);
  expect(await db.select({ version: users.accessVersion }).from(users)).toEqual([{ version: 2 }]);
  expect(await db.$count(auditLogs)).toBe(1);
  expect(await verifyAccessToken(db, first)).toBeNull();
  expect(await resolveClientSessionForUse(db, binding)).toEqual({ status: "terminated" });
});

async function authorization() {
  const { db } = harness();
  const { binding } = await session();
  const codeDigest = digest(randomUUID());
  const key = { ...oidc, codeDigest, expectedIssuer: issuer };
  await saveAuthorizationCode(db, {
    ...binding,
    codeDigest,
    issuer,
    payload: { redirectUri: "https://client.example" },
    ttlSeconds: 60,
  });
  const access = grant();
  const issue = async (tx: SqlSession) => {
    const result = await issueFamily(tx, { ...binding, refreshToken: randomUUID(), ttlSeconds: 400 });
    if (result.kind !== "issued") throw new Error("Family issue failed");
    const { tokenDigest } = await saveAccessToken(tx, { ...access, ...binding, refreshFamilyId: result.familyId });
    return { issuedTokenDigest: tokenDigest, issuedRefreshFamilyId: result.familyId, value: access.bearer };
  };
  return { key, issue, access, binding };
}

test("a transaction can revoke sessions committed after its snapshot of now()", async () => {
  const { db } = harness();
  await db.transaction(async (tx) => {
    await tx.execute(sql`select now()`);
    const { binding } = await session();
    const [created] = await tx.execute<{ newer: boolean }>(sql`
      select created_at > now() as newer from user_session
    `);
    expect(created?.newer).toBe(true);
    expect(await revokeUserSession(tx, binding.userSessionId)).toEqual({
      userSessionsTerminated: 1,
      clientSessionsTerminated: 1,
    });
    await session();
    expect(await revokeClientSessionsByClientCode(tx, oidc.clientCode)).toEqual({ clientSessionsTerminated: 1 });
  });
});

test("overlapping user and client revocations terminate each client session exactly once", async () => {
  const { db } = harness();
  const { userId } = await session();
  await Promise.all(Array.from({ length: 15 }, () => session(userId)));
  const results = await releaseTogether([
    () => revokeUserSessionsExcept(db, userId),
    () => revokeClientSessionsByClientCode(db, oidc.clientCode),
  ]);
  expect(results.reduce((total, row) => total + row.clientSessionsTerminated, 0)).toBe(16);
  expect(await db.$count(clientSessions, sql`revoked_at is not null`)).toBe(16);
});

test.each(["disable", "revoke"])("non-refresh exchange rejects a concurrent %s before delivery", async (action) => {
  const { db } = harness();
  const { key, access, binding } = await authorization();
  const exchange = createCodeExchange(db, () => new Error("storage unavailable"));
  const invalid = new Error("invalid grant");
  let delivered = false;
  const result = await exchange(
    key,
    async (tx) => {
      expect((await resolveClientSessionForUse(tx, binding)).status).toBe("resolved");
      if (action === "disable") await db.update(users).set({ status: UserStatus.Disable });
      else await revokeUserSession(db, binding.userSessionId);
      return {
        access,
        deliver: async () => {
          delivered = true;
          return "id_token";
        },
      };
    },
    () => invalid,
  );
  expect(delivered).toBe(false);
  expect(result).toMatchObject({ kind: "failed", error: invalid });
  expect(await db.$count(accessTokens)).toBe(0);
  expect(await readAuthorizationCode(db, key)).toBeNull();
});

test("post-commit failure revokes credentials that are already visible to another connection", async () => {
  const { db } = harness();
  const { key, access } = await authorization();
  const exchange = createCodeExchange(db, (cause) => new Error("Storage unavailable", { cause }));
  const failure = new Error("Limiter unavailable");
  const result = await exchange(
    key,
    async () => ({ access, deliver: async () => access.bearer }),
    () => new Error("Invalid grant"),
    async () => {
      expect(await readAuthorizationCode(db, key)).toBeNull();
      expect(await verifyAccessToken(db, access)).not.toBeNull();
      throw failure;
    },
  );
  expect(result).toMatchObject({ kind: "failed", error: failure, compensation: { status: "removed" } });
  expect(await verifyAccessToken(db, access)).toBeNull();
});

test("a failed outer commit leaves the code usable and skips post-commit effects", async () => {
  const { db } = harness();
  const { key, access } = await authorization();
  const exchange = createCodeExchange(db, (cause) => new Error("Storage unavailable", { cause }));
  let cleared = false;
  const failure = await captureRejection(
    exchange(
      key,
      async (tx) => {
        await tx.execute(
          sql`create temporary table commit_failure (id int unique deferrable initially deferred) on commit drop`,
        );
        await tx.execute(sql`insert into commit_failure values (1), (1)`);
        return { access, deliver: async () => access.bearer };
      },
      () => new Error("Invalid grant"),
      async () => {
        cleared = true;
      },
    ),
  );
  expect(failure).toMatchObject({ cause: { code: "23505" } });
  expect(cleared).toBe(false);
  expect(await readAuthorizationCode(db, key)).not.toBeNull();
  expect(await db.$count(accessTokens)).toBe(0);
});

test("the first issuer mismatch consumes the code without issuing credentials", async () => {
  const { db } = harness();
  const { key, issue } = await authorization();
  expect(await exchangeAuthorizationCode(db, { ...key, expectedIssuer: "wrong" }, issue)).toEqual({
    kind: "issuer_mismatch",
  });
  expect(await readAuthorizationCode(db, key)).toBeNull();
  expect(await db.$count(accessTokens)).toBe(0);
});

test("ten exchanges consume once and every replay revokes both issuer-bound credentials", async () => {
  const { db } = harness();
  const { key, issue, access } = await authorization();
  expect(await readAuthorizationCode(db, key)).toMatchObject({
    issuer,
    payload: { redirectUri: "https://client.example" },
  });

  let issued = 0;
  const results = await releaseTogether(
    Array.from(
      { length: 10 },
      () => () =>
        exchangeAuthorizationCode(db, key, async (tx, code) => {
          issued++;
          expect(code.consumedAt).toBeInstanceOf(Date);
          return issue(tx);
        }),
    ),
  );
  expect(issued).toBe(1);
  expect(results.filter((row) => row.kind === "issued")).toMatchObject([{ kind: "issued", value: access.bearer }]);
  expect(results.filter((row) => row.kind === "replayed")).toHaveLength(9);
  expect(await readAuthorizationCode(db, key)).toBeNull();
  expect(await verifyAccessToken(db, access)).toBeNull();
  expect(await db.select().from(accessTokens)).toMatchObject([{ revokedAt: expect.any(Date) }]);
  expect(await db.select().from(refreshTokenFamilies)).toMatchObject([
    { status: "revoked", revokedAt: expect.any(Date) },
  ]);
});

for (const sqlError of [false, true]) {
  test(`a ${sqlError ? "constraint" : "protocol"} failure rolls back issuance but commits code consumption`, async () => {
    const { db } = harness();
    const { key, issue } = await authorization();
    const invalid = new Error("invalid PKCE verifier");
    const result = await exchangeAuthorizationCode(db, key, async (tx) => {
      await issue(tx);
      if (sqlError) await issue(tx);
      throw invalid;
    });
    if (result.kind !== "failed") throw new Error("Expected failed issuance");
    const { error } = result;
    if (sqlError) expect(extractPostgresError(error)?.code).toBe("23505");
    else expect(error).toBe(invalid);
    expect(await db.select().from(authorizationCodes)).toMatchObject([
      { consumedAt: expect.any(Date), issuedTokenDigest: null, issuedRefreshFamilyId: null },
    ]);
    expect(await exchangeAuthorizationCode(db, key, issue)).toEqual({
      familyRevoked: false,
      tokenRevoked: false,
      kind: "replayed",
      issuedTokenDigest: null,
      issuedRefreshFamilyId: null,
    });
    expect(await db.$count(refreshTokenFamilies)).toBe(0);
    expect(await db.$count(refreshTokens)).toBe(0);
    expect(await db.$count(accessTokens)).toBe(0);
  });
}

test("wrong client, protocol, issuer and expired code cannot revoke a successful exchange", async () => {
  const { db } = harness();
  const { key, issue, access } = await authorization();
  expect((await exchangeAuthorizationCode(db, key, issue)).kind).toBe("issued");
  for (const other of [
    { ...key, expectedIssuer: "wrong" },
    { ...key, clientCode: "other" },
    { ...key, protocol: "custom_sso" as const },
  ]) {
    expect(await exchangeAuthorizationCode(db, other, issue)).toEqual({ kind: "missing" });
  }
  await db.update(authorizationCodes).set({ issuedAt: yesterday, expiresAt: expired });
  expect(await exchangeAuthorizationCode(db, key, issue)).toEqual({ kind: "missing" });
  expect(await verifyAccessToken(db, access)).not.toBeNull();
});

function stateKey() {
  return { handleDigest: digest(randomUUID()), browserDigest: digest(randomUUID()) };
}

test("one-shot state checks browser, logout CSRF and expiry before a single atomic consume", async () => {
  const { db } = harness();
  const logout = { kind: "oidc_logout" as const, ...stateKey(), csrfDigest: digest("csrf") };
  const trusted = { kind: "sso_trusted_resume" as const, ...stateKey() };
  for (const key of [logout, trusted]) {
    await saveTransientState(db, { ...key, payload: { clientCode: oidc.clientCode }, ttlSeconds: 60 });
    expect(await consumeTransientState(db, { ...key, browserDigest: digest("wrong") })).toBeNull();
    if (key.kind === "oidc_logout") {
      expect(await readTransientState(db, { ...key, csrfDigest: digest("wrong") })).toBeNull();
      expect(await consumeTransientState(db, { ...key, csrfDigest: digest("wrong") })).toBeNull();
    }
    const consumed = await releaseTogether(Array.from({ length: 10 }, () => () => consumeTransientState(db, key)));
    expect(consumed.filter(Boolean)).toHaveLength(1);
    expect(await readTransientState(db, key)).toBeNull();
    await saveTransientState(db, { ...key, ttlSeconds: 60, payload: {} });
    await db.update(protocolTransientStates).set({ createdAt: yesterday, expiresAt: expired });
    expect(await consumeTransientState(db, key)).toBeNull();
  }
});

async function populateStorage() {
  const { db } = harness();
  const { userId, binding, familyId } = await familySession();
  await recordOidcIssuer(db, binding.clientSessionId, issuer);
  await db.insert(oidcBackchannelLogoutDeliveries).values({
    id: randomUUID(),
    issuer,
    clientCode: binding.clientCode,
    subjectIdentifier: randomUUID(),
    triggerReason: "admin_revoke",
    backchannelLogoutUri: "https://rp.example/logout",
    status: "failed",
    createdAt: sql`now()`,
    nextAttemptAt: sql`now()`,
  });
  const access = grant();
  await saveAccessToken(db, { ...binding, ...access, refreshFamilyId: familyId });
  await saveAuthorizationCode(db, {
    ...binding,
    issuer,
    codeDigest: digest(randomUUID()),
    payload: {},
    ttlSeconds: 60,
  });
  await saveTransientState(db, { kind: "oidc_cont", ...stateKey(), payload: {}, ttlSeconds: 60 });
  await db.insert(loginFailureEvents).values({ userId, expiresAt: sql`now()+interval '1 hour'` });
  await db
    .insert(loginRestrictions)
    .values({ userId, triggerMethod: "password", restrictedUntil: sql`now()+interval '1 hour'` });
  return access;
}

const sessionCounts = {
  access_token: 1,
  authorization_code: 1,
  protocol_transient_state: 1,
  refresh_token: 1,
  refresh_token_family: 1,
  oidc_client_session_issuer: 1,
  oidc_backchannel_logout_delivery: 1,
  client_session: 1,
  user_session: 1,
};

test("bounded child-first expiry sweeps all stores, reports backlog and keeps live rows", async () => {
  const { db } = harness();
  await populateStorage();
  await saveTransientState(db, { kind: "oidc_cont", ...stateKey(), payload: {}, ttlSeconds: 60 });
  const age = { createdAt: yesterday, expiresAt: expired };
  const issued = { issuedAt: yesterday, expiresAt: expired };
  await db.update(accessTokens).set(issued);
  await db.update(authorizationCodes).set(issued);
  await db.update(protocolTransientStates).set(age);
  await db.update(refreshTokens).set(issued);
  await db.update(refreshTokenFamilies).set({ ...age, replayRetentionExpiresAt: expired });
  await db.update(oidcBackchannelLogoutDeliveries).set({ createdAt: sql`now()-interval '8 days'` });
  await db.update(clientSessions).set(age);
  await db.update(userSessions).set(age);
  await db.update(loginFailureEvents).set({ occurredAt: yesterday, expiresAt: expired });
  await db.update(loginRestrictions).set({ restrictedUntil: expired });
  const live = await populateStorage();
  const options = { batchSize: 1, maxBatchesPerTable: 1 };
  const first = await cleanupExpiredSessionStorage(db, options);
  expect(first).toEqual({ deleted: { ...sessionCounts, login_failure_event: 1, login_restriction: 1 }, hasMore: true });
  const second = await cleanupExpiredSessionStorage(db, options);
  expect(second.hasMore).toBe(false);
  expect(second.deleted.protocol_transient_state).toBe(1);
  expect(Object.values(second.deleted).reduce((a, b) => a + b)).toBe(1);
  for (const table of [
    accessTokens,
    authorizationCodes,
    protocolTransientStates,
    refreshTokens,
    refreshTokenFamilies,
    oidcClientSessionIssuers,
    oidcBackchannelLogoutDeliveries,
    clientSessions,
    userSessions,
    loginFailureEvents,
    loginRestrictions,
  ]) {
    expect(await db.$count(table)).toBe(1);
  }
  expect(await verifyAccessToken(db, live)).not.toBeNull();
  expect(Object.values((await cleanupExpiredSessionStorage(db)).deleted).every((n) => n === 0)).toBe(true);
});

test("ops clear returns exact child counts, leaves login restrictions intact and respects outer rollback", async () => {
  const { db } = harness();
  const live = await populateStorage();
  const abort = new Error("rollback");
  expect(
    await captureRejection(
      db.transaction(async (tx) => {
        expect(await clearAllSessionsAndTokens(tx)).toEqual(sessionCounts);
        expect(await verifyAccessToken(tx, live)).toBeNull();
        throw abort;
      }),
    ),
  ).toBe(abort);
  expect(await verifyAccessToken(db, live)).not.toBeNull();
  expect(await clearAllSessionsAndTokens(db)).toEqual(sessionCounts);
  expect(await db.$count(loginFailureEvents)).toBe(1);
  expect(await db.$count(loginRestrictions)).toBe(1);
  expect(Object.values(await clearAllSessionsAndTokens(db)).every((n) => n === 0)).toBe(true);
});

test("client offboarding has no 10,000-session capture ceiling", async () => {
  const { db } = harness();
  const user = await seedUser(db);
  await db.execute(sql`WITH roots AS (
    INSERT INTO user_session(id,user_id,token_digest,access_version,auth_time,amr,expires_at)
    SELECT gen_random_uuid(),${user.id},sha256(n::text::bytea),1,now(),ARRAY['pwd'],now()+interval '1 hour'
    FROM generate_series(1,10001) AS n RETURNING id,user_id,expires_at
  )
  INSERT INTO client_session(id,user_id,user_session_id,client_code,protocol,expires_at)
    SELECT gen_random_uuid(),user_id,id,${oidc.clientCode},'oidc',expires_at FROM roots`);
  expect(await revokeClientSessionsByClientCode(db, oidc.clientCode)).toEqual({ clientSessionsTerminated: 10001 });
  expect((await listSessions(db, { kind: "clientSession", offset: 0, limit: 1 })).total).toBe(0);
});
