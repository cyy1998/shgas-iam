import { expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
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
