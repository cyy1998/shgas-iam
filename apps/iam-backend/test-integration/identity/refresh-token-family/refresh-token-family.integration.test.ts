import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createRefreshTokenStore, RefreshTokenStateUnavailableError } from "@backend/identity/refresh-token-family";
import { captureRejection } from "@iam/test-support/assertions";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import { z } from "zod";

const harness = useExclusiveRedisTestHarness();
const gracePayloadSchema = z.object({ accessToken: z.string(), refreshToken: z.string() }).strict();

async function fixture(graceWindowMs = 5000) {
  const {
    clients: { redis },
    keyPrefix: prefix,
  } = await harness().openScope("refresh-token", ["redis"]);
  const accessTokenKeyPrefix = `${prefix}token:`;
  const store = createRefreshTokenStore({
    redis,
    prefix,
    accessTokenKeyPrefix,
    bearerPrefix: "rt_",
    graceWindowMs,
    gracePayloadSchema,
  });
  const familyId = randomUUID();
  const clientId = "test-client";
  const family = {
    familyId,
    clientId,
    userSessionId: randomUUID(),
    clientSessionId: randomUUID(),
    userSessionInstance: randomUUID(),
    clientSessionInstance: randomUUID(),
  };
  const keys = {
    family: `${prefix}rfam:${familyId}`,
    accessHistory: `${prefix}rfam_at:${familyId}`,
    refresh: (bearer: string) => `${prefix}rt:${store.digest(bearer)}`,
    access: (bearer: string) => `${prefix}token:${store.digest(bearer)}`,
    grace: (bearer: string) => `${prefix}rgrace:${store.digest(bearer)}`,
  };

  const [seconds, microseconds] = await redis.time();
  const now = Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000);
  const first = { accessToken: `at_${randomUUID()}`, refreshToken: store.generateBearer() };
  const firstExpiry = now + 90_000;
  const firstAccessState = JSON.stringify({ familyId, clientId, expiresAt: firstExpiry });
  await redis.set(keys.access(first.accessToken), firstAccessState, "PXAT", firstExpiry);
  const original = {
    ...family,
    refreshToken: first.refreshToken,
    currentAccessDigest: store.digest(first.accessToken),
    metadata: {},
    expiresAt: firstExpiry,
  };
  const issued = await store.issueFamily(original);
  expect(issued).toMatchObject({ kind: "issued", familyId, generation: 1, expiresAt: firstExpiry });

  function candidate(oldRefreshToken: string) {
    const accessToken = `at_${randomUUID()}`;
    const newRefreshToken = store.generateBearer();
    const newAccessExpiresAt = now + 30_000;
    return {
      familyId,
      clientId,
      userSessionInstance: family.userSessionInstance,
      clientSessionInstance: family.clientSessionInstance,
      oldRefreshToken,
      newRefreshToken,
      newAccessTokenDigest: store.digest(accessToken),
      newAccessTokenValue: JSON.stringify({ familyId, clientId, expiresAt: newAccessExpiresAt }),
      newAccessExpiresAt,
      newRefreshExpiresAt: now + 120_000,
      graceFingerprint: store.digest("stable request fingerprint"),
      gracePayload: { refreshToken: newRefreshToken, accessToken },
      nextMetadata: { profile: "basic" },
    };
  }

  return { redis, prefix, store, family, keys, first, firstExpiry, original, candidate };
}

test("rotates multiple generations and writes access state with the caller's exact deadlines", async () => {
  const { redis, store, keys, family, first, firstExpiry, candidate } = await fixture();
  const inspection = await store.inspect(first.refreshToken, family.clientId);
  expect(inspection).toMatchObject({
    kind: "active",
    family: { ...family, currentGeneration: 1, status: "active", metadata: {} },
    token: { generation: 1, expiresAt: firstExpiry },
  });
  const second = candidate(first.refreshToken);
  const rotation = await store.rotateOrClaimGrace(second);
  expect(rotation).toMatchObject({ kind: "rotated", generation: 2, expiresAt: second.newRefreshExpiresAt });
  const third = candidate(second.newRefreshToken);
  third.newRefreshExpiresAt -= 500;
  const anotherRotation = await store.rotateOrClaimGrace(third);
  expect(anotherRotation).toMatchObject({ kind: "rotated", generation: 3, expiresAt: third.newRefreshExpiresAt });

  const access = await redis.get(keys.access(third.gracePayload.accessToken));
  const accessExpiry = await redis.pexpiretime(keys.access(third.gracePayload.accessToken));
  const refreshExpiry = await redis.pexpiretime(keys.refresh(third.newRefreshToken));
  const familyExpiry = await redis.pexpiretime(keys.family);
  const previousExpiry = await redis.pexpiretime(keys.refresh(second.newRefreshToken));
  expect(access).toBe(third.newAccessTokenValue);
  expect(accessExpiry).toBe(third.newAccessExpiresAt);
  expect(refreshExpiry).toBe(third.newRefreshExpiresAt);
  expect([familyExpiry, previousExpiry]).toEqual([second.newRefreshExpiresAt, second.newRefreshExpiresAt]);
  const active = await store.inspect(third.newRefreshToken, family.clientId);
  expect(active).toMatchObject({
    kind: "active",
    token: { generation: 3, status: "active", digest: store.digest(third.newRefreshToken) },
    family: { status: "active", previousDigest: store.digest(second.newRefreshToken), metadata: third.nextMetadata },
  });
});

test("ten concurrent requests within grace converge on the rotated credentials", async () => {
  const { store, family, first, candidate } = await fixture();
  const requests = Array.from({ length: 10 }, () => candidate(first.refreshToken));
  const results = await Promise.all(requests.map((input) => store.rotateOrClaimGrace(input)));
  const winningIndex = results.findIndex((result) => result.kind === "rotated");
  const winningRequest = requests[winningIndex];
  if (!winningRequest) throw new Error("No concurrent rotation committed");
  const hits = results.filter((result) => result.kind === "grace_hit");
  expect(hits).toHaveLength(9);
  for (const hit of hits) {
    expect(hit).toEqual({
      kind: "grace_hit",
      familyId: family.familyId,
      generation: 2,
      payload: winningRequest.gracePayload,
    });
  }
  const next = await store.rotateOrClaimGrace(candidate(winningRequest.newRefreshToken));
  expect(next).toMatchObject({ kind: "rotated", generation: 3 });
});

test("a lost Redis reply reports unknown and a retry claims the committed rotation", async () => {
  const { redis, prefix, store, family, first, candidate } = await fixture();
  const interrupted = createRefreshTokenStore({
    redis: {
      async eval(script, keyCount, ...args) {
        await redis.eval(script, keyCount, ...args);
        throw new Error("Injected response loss after Redis execution");
      },
    },
    prefix,
    accessTokenKeyPrefix: `${prefix}token:`,
    bearerPrefix: "rt_",
    graceWindowMs: 5000,
    gracePayloadSchema,
  });
  const sent = candidate(first.refreshToken);
  const lost = await captureRejection(interrupted.rotateOrClaimGrace(sent));
  expect(lost).toBeInstanceOf(RefreshTokenStateUnavailableError);
  expect(lost).toMatchObject({ outcome: "unknown" });
  const retry = await store.rotateOrClaimGrace(candidate(first.refreshToken));
  expect(retry).toEqual({
    kind: "grace_hit",
    familyId: family.familyId,
    generation: 2,
    payload: sent.gracePayload,
  });
});

test("ten concurrent requests without grace commit one rotation and revoke it on replay", async () => {
  const { redis, keys, store, family, first, candidate } = await fixture(0);
  const requests = Array.from({ length: 10 }, () => candidate(first.refreshToken));
  const results = await Promise.all(requests.map((input) => store.rotateOrClaimGrace(input)));
  const winningIndex = results.findIndex((result) => result.kind === "rotated");
  const winningRequest = requests[winningIndex];
  if (!winningRequest) throw new Error("No concurrent rotation committed");
  expect(results.filter((result) => result.kind === "rotated")).toHaveLength(1);
  expect(results.filter((result) => result.kind === "replayed")).toEqual([
    { kind: "replayed", familyId: family.familyId, revokedCurrentRefresh: true, revokedCurrentAccess: true },
  ]);
  expect(results.filter((result) => result.kind === "family_revoked")).toHaveLength(8);
  const activeKeys = await redis.exists(
    keys.refresh(winningRequest.newRefreshToken),
    keys.access(winningRequest.gracePayload.accessToken),
  );
  expect(activeKeys).toBe(0);
});

test("using the successor ends predecessor grace and replay revokes credentials across generations", async () => {
  const { redis, store, keys, first, family, candidate } = await fixture();
  const second = candidate(first.refreshToken);
  const third = candidate(second.newRefreshToken);
  await store.rotateOrClaimGrace(second);
  const inGrace = await store.inspect(first.refreshToken, family.clientId);
  expect(inGrace.kind).toBe("grace_eligible");
  await store.rotateOrClaimGrace(third);
  const previousGrace = await redis.exists(keys.grace(first.refreshToken));
  expect(previousGrace).toBe(0);
  const beforeReplay = await store.inspect(first.refreshToken, family.clientId);
  expect(beforeReplay.kind).toBe("replayed");
  const accessKeys = [first.accessToken, second.gracePayload.accessToken, third.gracePayload.accessToken].map(
    keys.access,
  );
  expect(await redis.exists(keys.refresh(third.newRefreshToken), ...accessKeys)).toBe(4);
  const wrongClient = await store.revokeOnReplay(first.refreshToken, "wrong-client");
  expect(wrongClient).toEqual({ kind: "mismatch" });
  const replay = await store.rotateOrClaimGrace(candidate(first.refreshToken));
  expect(replay).toEqual({
    kind: "replayed",
    familyId: family.familyId,
    revokedCurrentRefresh: true,
    revokedCurrentAccess: true,
  });
  const remaining = await redis.exists(
    keys.accessHistory,
    keys.refresh(third.newRefreshToken),
    keys.grace(second.newRefreshToken),
    ...accessKeys,
  );
  expect(remaining).toBe(0);
  const revoked = await store.inspect(first.refreshToken, family.clientId);
  expect(revoked).toMatchObject({ kind: "family_revoked", family: { status: "revoked", currentGeneration: 3 } });
});

test("replay revokes the newest 64 live predecessor access tokens and the current token", async () => {
  const { redis, store, keys, first, family, candidate } = await fixture(0);
  const accessKeys = [keys.access(first.accessToken)];
  let refreshToken = first.refreshToken;
  for (let generation = 2; generation <= 66; generation++) {
    const next = candidate(refreshToken);
    expect(await store.rotateOrClaimGrace(next)).toMatchObject({ kind: "rotated", generation });
    accessKeys.push(keys.access(next.gracePayload.accessToken));
    refreshToken = next.newRefreshToken;
  }
  expect(await redis.exists(...accessKeys)).toBe(66);
  expect(await store.revokeOnReplay(first.refreshToken, family.clientId)).toMatchObject({ kind: "revoked" });
  expect(await redis.exists(...accessKeys.slice(1))).toBe(0);
  expect(await redis.exists(keys.access(first.accessToken))).toBe(1);
});

test("revokeOnReplay atomically revokes current credentials once Redis grace expires", async () => {
  const { redis, keys, store, family, first, candidate } = await fixture(75);
  const second = candidate(first.refreshToken);
  await store.rotateOrClaimGrace(second);
  await Bun.sleep(100);
  const predecessor = await store.inspect(first.refreshToken, family.clientId);
  expect(predecessor.kind).toBe("replayed");
  const latest = await store.inspect(second.newRefreshToken, family.clientId);
  expect(latest.kind).toBe("active");
  const replay = await store.revokeOnReplay(first.refreshToken, family.clientId);
  expect(replay).toEqual({
    kind: "revoked",
    familyId: family.familyId,
    revokedCurrentRefresh: true,
    revokedCurrentAccess: true,
  });
  const remaining = await redis.exists(
    keys.refresh(second.newRefreshToken),
    keys.access(second.gracePayload.accessToken),
  );
  expect(remaining).toBe(0);
});

test("a different fingerprint within grace leaves the winning credentials and original retry intact", async () => {
  const { store, family, first, candidate } = await fixture();
  const winner = candidate(first.refreshToken);
  await store.rotateOrClaimGrace(winner);
  const replay = await store.revokeOnReplay(first.refreshToken, family.clientId);
  expect(replay.kind).toBe("grace_eligible");
  const conflict = await store.rotateOrClaimGrace({ ...candidate(first.refreshToken), graceFingerprint: "different" });
  expect(conflict).toEqual({ kind: "grace_conflict", familyId: family.familyId });
  const retry = await store.rotateOrClaimGrace(candidate(first.refreshToken));
  expect(retry).toMatchObject({ kind: "grace_hit", payload: winner.gracePayload });
  const successor = await store.inspect(winner.newRefreshToken, family.clientId);
  expect(successor.kind).toBe("active");
});

test("Redis values contain no bearer plaintext, all keys expire, and a different bearer cannot unseal grace", async () => {
  const { redis, prefix, keys, store, family, first, candidate } = await fixture();
  const second = candidate(first.refreshToken);
  await store.rotateOrClaimGrace(second);
  const allKeys = await redis.keys(`${prefix}*`);
  expect(allKeys.sort()).toEqual(
    [
      keys.family,
      keys.accessHistory,
      keys.access(first.accessToken),
      keys.access(second.gracePayload.accessToken),
      keys.refresh(first.refreshToken),
      keys.refresh(second.newRefreshToken),
      keys.grace(first.refreshToken),
    ].sort(),
  );
  const storedFamily = JSON.parse((await redis.get(keys.family)) ?? "{}") as Record<string, unknown>;
  expect(storedFamily).not.toHaveProperty("currentAccessExpiresAt");
  expect(storedFamily).not.toHaveProperty("activeAccessTokens");
  const values = await redis.mget(...allKeys);
  const raw = JSON.stringify(values);
  for (const bearer of [
    first.refreshToken,
    first.accessToken,
    second.newRefreshToken,
    second.gracePayload.accessToken,
  ]) {
    expect(raw).not.toContain(bearer);
  }
  const ttls = await Promise.all(allKeys.map((key) => redis.pttl(key)));
  expect(ttls.every((ttl) => ttl > 0)).toBe(true);

  const inspection = await store.inspect(first.refreshToken, family.clientId);
  const sealed = await redis.get(keys.grace(first.refreshToken));
  if (inspection.kind !== "grace_eligible" || sealed === null || inspection.family.graceUntil === undefined) {
    throw new Error("Expected sealed grace with a Redis deadline");
  }
  const wrongBearer = store.generateBearer();
  const wrongDigest = store.digest(wrongBearer);
  // Simulate a misplaced ciphertext even though the replacement digest passes the Redis lookup.
  await redis.set(keys.family, JSON.stringify({ ...inspection.family, previousDigest: wrongDigest }), "KEEPTTL");
  await redis.set(
    keys.refresh(wrongBearer),
    JSON.stringify({ ...inspection.token, digest: wrongDigest }),
    "PXAT",
    inspection.token.expiresAt,
  );
  await redis.set(keys.grace(wrongBearer), sealed, "PXAT", inspection.family.graceUntil);
  const failure = await captureRejection(store.rotateOrClaimGrace(candidate(wrongBearer)));
  expect(failure).toBeInstanceOf(RefreshTokenStateUnavailableError);
  expect(failure).toMatchObject({ outcome: "corrupt" });
});

test("collision and instance checks take effect before writes", async () => {
  const { redis, keys, store, family, first, original, candidate } = await fixture();
  const collision = await captureRejection(store.issueFamily(original));
  expect(collision).toBeInstanceOf(Error);
  const next = candidate(first.refreshToken);
  for (const instance of ["userSessionInstance", "clientSessionInstance"] as const) {
    const mismatch = await store.rotateOrClaimGrace({ ...next, [instance]: randomUUID() });
    expect(mismatch).toEqual({ kind: "mismatch" });
  }
  await redis.set(keys.access(next.gracePayload.accessToken), "existing", "PXAT", next.newAccessExpiresAt);
  const accessCollision = await captureRejection(store.rotateOrClaimGrace(next));
  expect(accessCollision).toBeInstanceOf(Error);
  const refreshCollision = await captureRejection(
    store.rotateOrClaimGrace({ ...next, newRefreshToken: first.refreshToken }),
  );
  expect(refreshCollision).toBeInstanceOf(Error);
  const stored = await redis.get(keys.access(next.gracePayload.accessToken));
  const inspection = await store.inspect(first.refreshToken, family.clientId);
  const partial = await redis.exists(keys.refresh(next.newRefreshToken), keys.grace(first.refreshToken));
  expect(stored).toBe("existing");
  expect(inspection).toMatchObject({ kind: "active", family: { currentGeneration: 1 } });
  expect(partial).toBe(0);
});

test("revokeFamily deletes current credentials and grace while retaining the family deadline", async () => {
  const { redis, keys, store, family, first, candidate } = await fixture();
  const second = candidate(first.refreshToken);
  await store.rotateOrClaimGrace(second);
  const revoked = await store.revokeFamily(family.familyId);
  expect(revoked).toMatchObject({ kind: "revoked", revokedCurrentRefresh: true, revokedCurrentAccess: true });
  const repeated = await store.revokeFamily(family.familyId);
  expect(repeated).toEqual({ kind: "family_revoked", familyId: family.familyId });
  const remaining = await redis.exists(
    keys.accessHistory,
    keys.refresh(second.newRefreshToken),
    keys.access(second.gracePayload.accessToken),
    keys.grace(first.refreshToken),
  );
  const familyExpiry = await redis.pexpiretime(keys.family);
  expect(remaining).toBe(0);
  expect(familyExpiry).toBe(second.newRefreshExpiresAt);
});

test("compensation removes only matching initial issuance and revokes an advanced generation", async () => {
  const initial = await fixture();
  const mismatch = await initial.store.compensateIssuedFamily(initial.family.familyId, initial.store.generateBearer());
  expect(mismatch.kind).toBe("mismatch");
  const removed = await initial.store.compensateIssuedFamily(initial.family.familyId, initial.first.refreshToken);
  expect(removed).toEqual({ kind: "removed", familyId: initial.family.familyId });
  const initialKeys = await initial.redis.exists(initial.keys.family, initial.keys.refresh(initial.first.refreshToken));
  expect(initialKeys).toBe(0);

  const { redis, store, keys, family, first, candidate } = await fixture();
  const second = candidate(first.refreshToken);
  await store.rotateOrClaimGrace(second);
  const third = candidate(second.newRefreshToken);
  await store.rotateOrClaimGrace(third);
  await redis.del(keys.refresh(first.refreshToken));
  const revoked = await store.compensateIssuedFamily(family.familyId, first.refreshToken);
  expect(revoked).toMatchObject({ kind: "revoked", revokedCurrentRefresh: true, revokedCurrentAccess: true });
  const remaining = await redis.exists(
    keys.refresh(third.newRefreshToken),
    keys.access(third.gracePayload.accessToken),
  );
  expect(remaining).toBe(0);
});

test("invalid bearer formats and expired issue or rotation inputs cannot create Redis state", async () => {
  const { store, redis, keys, family, first, original, candidate } = await fixture();
  expect(store.isValidBearerFormat(first.refreshToken)).toBe(true);
  const malformed = await store.inspect(`${first.refreshToken}\n`, family.clientId);
  expect(malformed).toEqual({ kind: "missing" });
  const issue = await store.issueFamily({ ...original, expiresAt: 1 });
  expect(issue).toEqual({ kind: "expired" });
  const second = candidate(first.refreshToken);
  const expiredAccess = await store.rotateOrClaimGrace({ ...second, newAccessExpiresAt: 1 });
  expect(expiredAccess).toEqual({ kind: "expired" });
  const expiredRefresh = await store.rotateOrClaimGrace({ ...second, newRefreshExpiresAt: 1 });
  expect(expiredRefresh).toEqual({ kind: "expired" });
  const inspection = await store.inspect(first.refreshToken, family.clientId);
  expect(inspection.kind).toBe("active");
  const partial = await redis.exists(
    keys.refresh(second.newRefreshToken),
    keys.access(second.gracePayload.accessToken),
  );
  expect(partial).toBe(0);
});

test("replay retention outlives sliding rotations and caps grace at newAccessExpiresAt", async () => {
  const { redis, prefix, store, keys, family, candidate } = await fixture(5_000);
  const now = Date.now();
  const rootDeadline = now + 60_000;
  // Re-issue a family with short initial refresh TTL (180ms) and longer root replay retention (60s).
  const slidingFamilyId = crypto.randomUUID();
  const rt1 = store.generateBearer();
  const at1 = `at_${crypto.randomUUID()}`;
  const issued = await store.issueFamily({
    ...family,
    familyId: slidingFamilyId,
    refreshToken: rt1,
    currentAccessDigest: store.digest(at1),
    metadata: { issuer: "https://iam.example/oidc", scope: "openid" },
    expiresAt: now + 180,
    replayRetentionExpiresAt: rootDeadline,
  });
  expect(issued.kind).toBe("issued");

  // Rotate RT1 -> RT2 with short 120ms access TTL (shorter than 5000ms grace!) and sliding 30s refresh TTL.
  const rt2 = store.generateBearer();
  const at2 = `at_${crypto.randomUUID()}`;
  const r2 = await store.rotateOrClaimGrace({
    familyId: slidingFamilyId,
    clientId: family.clientId,
    userSessionInstance: family.userSessionInstance,
    clientSessionInstance: family.clientSessionInstance,
    oldRefreshToken: rt1,
    newRefreshToken: rt2,
    newAccessTokenDigest: store.digest(at2),
    newAccessTokenValue: JSON.stringify({ access: at2 }),
    newAccessExpiresAt: now + 120,
    newRefreshExpiresAt: now + 30_000,
    graceFingerprint: "openid",
    gracePayload: { accessToken: at2, refreshToken: rt2 },
    nextMetadata: { issuer: "https://iam.example/oidc", scope: "openid" },
  });
  expect(r2.kind).toBe("rotated");

  // Wait past both RT1's original 180ms refresh TTL and AT2's 120ms TTL (still well within 5000ms grace!).
  await Bun.sleep(220);

  // Grace MUST NOT return the expired AT2, and RT1 MUST still be retained for replay detection!
  const inspectedRt1 = await store.inspect(rt1, family.clientId);
  expect(inspectedRt1.kind).toBe("replayed");
  const rt1Pexpire = await redis.pexpiretime(keys.refresh(rt1));
  expect(rt1Pexpire).toBe(rootDeadline);

  // Rotate RT2 -> RT3 before replaying RT1 to prove early RT1 still kills later sliding RT3.
  const rt3 = store.generateBearer();
  const at3 = `at_${crypto.randomUUID()}`;
  const thirdAccessExpiresAt = Date.now() + 30_000;
  const r3 = await store.rotateOrClaimGrace({
    familyId: slidingFamilyId,
    clientId: family.clientId,
    userSessionInstance: family.userSessionInstance,
    clientSessionInstance: family.clientSessionInstance,
    oldRefreshToken: rt2,
    newRefreshToken: rt3,
    newAccessTokenDigest: store.digest(at3),
    newAccessTokenValue: JSON.stringify({ access: at3 }),
    newAccessExpiresAt: thirdAccessExpiresAt,
    newRefreshExpiresAt: Date.now() + 40_000,
    graceFingerprint: "openid",
    gracePayload: { accessToken: at3, refreshToken: rt3 },
    nextMetadata: { issuer: "https://iam.example/oidc", scope: "openid" },
  });
  expect(r3.kind).toBe("rotated");
  const active = await store.inspect(rt3, family.clientId);
  expect(active).toMatchObject({ kind: "active", family: { currentGeneration: 3 } });
  const rawHistory = await redis.get(`${prefix}rfam_at:${slidingFamilyId}`);
  expect(JSON.parse(rawHistory ?? "{}")).toEqual({
    version: 1,
    currentAccessDigest: store.digest(at3),
    currentAccessExpiresAt: thirdAccessExpiresAt,
  });

  const replayed = await store.rotateOrClaimGrace({
    ...candidate(rt1),
    familyId: slidingFamilyId,
    graceFingerprint: "openid",
  });
  expect(replayed).toEqual({
    kind: "replayed",
    familyId: slidingFamilyId,
    revokedCurrentRefresh: true,
    revokedCurrentAccess: true,
  });
  expect(await redis.exists(keys.refresh(rt3), keys.access(at3))).toBe(0);
});

test("maxGraceExpiresAt caps grace below access expiry and used-token replay revokes live access after family expiry", async () => {
  const { redis, store, family, keys } = await fixture();
  const cappedFamilyId = randomUUID();
  const rt1 = store.generateBearer();
  const at1 = `at_${randomUUID()}`;
  const now = Date.now();
  const rootDeadline = now + 60_000;
  expect(
    await store.issueFamily({
      ...family,
      familyId: cappedFamilyId,
      refreshToken: rt1,
      currentAccessDigest: store.digest(at1),
      metadata: {},
      expiresAt: now + 30_000,
      replayRetentionExpiresAt: rootDeadline,
    }),
  ).toMatchObject({ kind: "issued", generation: 1 });

  const rt2 = store.generateBearer();
  const at2 = `at_${randomUUID()}`;
  const rotated = await store.rotateOrClaimGrace({
    familyId: cappedFamilyId,
    clientId: family.clientId,
    userSessionInstance: family.userSessionInstance,
    clientSessionInstance: family.clientSessionInstance,
    oldRefreshToken: rt1,
    newRefreshToken: rt2,
    newAccessTokenDigest: store.digest(at2),
    newAccessTokenValue: JSON.stringify({ access: at2 }),
    newAccessExpiresAt: now + 30_000,
    newRefreshExpiresAt: now + 180,
    maxGraceExpiresAt: now + 90,
    graceFingerprint: "openid",
    gracePayload: { accessToken: at2, refreshToken: rt2 },
    nextMetadata: {},
  });
  expect(rotated.kind).toBe("rotated");

  await Bun.sleep(120);
  // Grace capped by maxGraceExpiresAt (90ms) expired even though access token (30s) and RT2 (180ms) are still live.
  expect((await store.inspect(rt1, family.clientId)).kind).toBe("replayed");

  await Bun.sleep(100);
  // Now RT2 / family.expiresAt (180ms) has ALSO expired, while AT2 (30s) is still live in Redis.
  expect(["missing", "expired"]).toContain((await store.inspect(rt2, family.clientId)).kind);
  expect((await store.inspect(rt1, family.clientId)).kind).toBe("replayed");
  expect(await redis.exists(keys.access(at2))).toBe(1);

  const replayed = await store.rotateOrClaimGrace({
    familyId: cappedFamilyId,
    clientId: family.clientId,
    userSessionInstance: family.userSessionInstance,
    clientSessionInstance: family.clientSessionInstance,
    oldRefreshToken: rt1,
    newRefreshToken: store.generateBearer(),
    newAccessTokenDigest: store.digest(`at_${randomUUID()}`),
    newAccessTokenValue: JSON.stringify({ access: "unused" }),
    newAccessExpiresAt: Date.now() + 30_000,
    newRefreshExpiresAt: Date.now() + 30_000,
    graceFingerprint: "openid",
    gracePayload: { accessToken: "unused", refreshToken: "unused" },
    nextMetadata: {},
  });
  expect(replayed).toMatchObject({ kind: "replayed", familyId: cappedFamilyId, revokedCurrentAccess: true });
  expect(await redis.exists(keys.access(at2))).toBe(0);
});

test("rejects rotation before consuming when maxGraceExpiresAt elapsed and enforces exclusive graceUntil bound", async () => {
  const { redis, store, family, first, keys, candidate } = await fixture();
  const expiredGraceCap = candidate(first.refreshToken);
  const rejected = await store.rotateOrClaimGrace({
    ...expiredGraceCap,
    maxGraceExpiresAt: Date.now() - 1,
  });
  expect(rejected).toEqual({ kind: "expired" });
  expect((await store.inspect(first.refreshToken, family.clientId)).kind).toBe("active");
  expect(await redis.exists(keys.refresh(expiredGraceCap.newRefreshToken))).toBe(0);
  expect(await redis.exists(keys.access(expiredGraceCap.gracePayload.accessToken))).toBe(0);

  // Rotate cleanly, then prove an alive rgrace key does not grant grace once now >= family.graceUntil.
  const committed = candidate(first.refreshToken);
  expect((await store.rotateOrClaimGrace(committed)).kind).toBe("rotated");
  expect(await redis.pexpire(keys.grace(first.refreshToken), 10_000)).toBe(1);

  const rawFamily = await redis.get(keys.family);
  if (!rawFamily) throw new Error("Expected active family");
  const parsedFamily = JSON.parse(rawFamily) as Record<string, unknown>;
  let offsetMs = 0;
  let observedReplay = false;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const [seconds, microseconds] = await redis.time();
    if (seconds === undefined || microseconds === undefined) throw new Error("Expected Redis TIME reply");
    const baseMs = Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000);
    const targetMs = baseMs + offsetMs;
    parsedFamily.graceUntil = targetMs;
    await redis.set(keys.family, JSON.stringify(parsedFamily), "KEEPTTL");
    const inspected = await store.inspect(first.refreshToken, family.clientId);
    if (inspected.kind !== "grace_eligible" && inspected.kind !== "replayed") {
      throw new Error(`Unexpected inspect kind: ${inspected.kind}`);
    }
    expect(inspected.kind).toBe(inspected.now < targetMs ? "grace_eligible" : "replayed");
    if (inspected.now >= targetMs) observedReplay = true;
    if (inspected.now === targetMs) break;
    offsetMs = Math.max(0, inspected.now - baseMs);
  }
  expect(observedReplay).toBe(true);
});

test("uses caller-supplied accessTokenKeyPrefix instead of hardcoding token:", async () => {
  const {
    clients: { redis },
    keyPrefix: prefix,
  } = await harness().openScope("custom-access-prefix", ["redis"]);
  const customAccessPrefix = `${prefix}custom-access:v2:`;
  const store = createRefreshTokenStore({
    redis,
    prefix,
    accessTokenKeyPrefix: customAccessPrefix,
    bearerPrefix: "rt_",
    graceWindowMs: 5000,
    gracePayloadSchema,
  });
  const familyId = randomUUID();
  const userSessionInstance = randomUUID();
  const clientSessionInstance = randomUUID();
  const rt1 = store.generateBearer();
  const at1 = `at_${randomUUID()}`;
  const now = Date.now();
  await redis.set(`${customAccessPrefix}${store.digest(at1)}`, JSON.stringify({ at1 }), "PXAT", now + 60_000);
  expect(
    await store.issueFamily({
      familyId,
      clientId: "app",
      userSessionId: randomUUID(),
      clientSessionId: randomUUID(),
      userSessionInstance,
      clientSessionInstance,
      refreshToken: rt1,
      currentAccessDigest: store.digest(at1),
      metadata: {},
      expiresAt: now + 60_000,
    }),
  ).toMatchObject({ kind: "issued", generation: 1 });

  const rt2 = store.generateBearer();
  const at2 = `at_${randomUUID()}`;
  const rotated = await store.rotateOrClaimGrace({
    familyId,
    clientId: "app",
    userSessionInstance,
    clientSessionInstance,
    oldRefreshToken: rt1,
    newRefreshToken: rt2,
    newAccessTokenDigest: store.digest(at2),
    newAccessTokenValue: JSON.stringify({ at2 }),
    newAccessExpiresAt: now + 30_000,
    newRefreshExpiresAt: now + 60_000,
    graceFingerprint: "custom",
    gracePayload: { accessToken: at2, refreshToken: rt2 },
    nextMetadata: {},
  });
  expect(rotated.kind).toBe("rotated");
  expect(await redis.exists(`${customAccessPrefix}${store.digest(at2)}`)).toBe(1);
  expect(await redis.exists(`${prefix}token:${store.digest(at2)}`)).toBe(0);

  const revoked = await store.revokeFamily(familyId);
  expect(revoked).toMatchObject({ kind: "revoked", revokedCurrentAccess: true });
  expect(await redis.exists(`${customAccessPrefix}${store.digest(at2)}`)).toBe(0);
});

test("keeps rfam strictly v1 across mixed old/new rotations and cleans up rfam_at on compensation", async () => {
  const { redis, prefix, store, family, keys, first, candidate } = await fixture(0);
  const compFamilyId = randomUUID();
  const compRt = store.generateBearer();
  const compAt = `at_${randomUUID()}`;
  const now = Date.now();
  await store.issueFamily({
    ...family,
    familyId: compFamilyId,
    refreshToken: compRt,
    currentAccessDigest: store.digest(compAt),
    currentAccessExpiresAt: now + 30_000,
    metadata: {},
    expiresAt: now + 60_000,
  });
  expect(await redis.exists(`${prefix}rfam_at:${compFamilyId}`)).toBe(1);
  expect(await store.compensateIssuedFamily(compFamilyId, compRt)).toEqual({
    kind: "removed",
    familyId: compFamilyId,
  });
  expect(await redis.exists(`${prefix}rfam_at:${compFamilyId}`)).toBe(0);

  const second = candidate(first.refreshToken);
  expect((await store.rotateOrClaimGrace(second)).kind).toBe("rotated");
  const oldPodAccess = `at_${randomUUID()}`;
  const oldPodRefresh = store.generateBearer();
  await redis.set(keys.access(oldPodAccess), JSON.stringify({ oldPod: true }), "PXAT", now + 30_000);
  const rawFamily = JSON.parse((await redis.get(keys.family)) ?? "{}") as Record<string, unknown>;
  expect(Object.keys(rawFamily).sort()).toEqual([
    "clientId",
    "clientSessionId",
    "clientSessionInstance",
    "createdAt",
    "currentAccessDigest",
    "currentDigest",
    "currentGeneration",
    "expiresAt",
    "familyId",
    "metadata",
    "previousDigest",
    "replayRetentionExpiresAt",
    "status",
    "userSessionId",
    "userSessionInstance",
    "version",
  ]);
  const oldPodRefreshDigest = store.digest(oldPodRefresh);
  await redis.set(
    keys.family,
    JSON.stringify({
      ...rawFamily,
      currentGeneration: 3,
      previousDigest: rawFamily.currentDigest,
      currentDigest: oldPodRefreshDigest,
      currentAccessDigest: store.digest(oldPodAccess),
    }),
    "KEEPTTL",
  );
  await redis.set(
    keys.refresh(oldPodRefresh),
    JSON.stringify({
      version: 1,
      familyId: family.familyId,
      generation: 3,
      status: "active",
      clientId: family.clientId,
      digest: oldPodRefreshDigest,
      issuedAt: now,
      expiresAt: rawFamily.expiresAt,
    }),
    "PXAT",
    Number(rawFamily.expiresAt),
  );

  const fourth = candidate(oldPodRefresh);
  expect((await store.rotateOrClaimGrace(fourth)).kind).toBe("rotated");
  const allAccessKeys = [
    keys.access(first.accessToken),
    keys.access(second.gracePayload.accessToken),
    keys.access(oldPodAccess),
    keys.access(fourth.gracePayload.accessToken),
  ];
  expect(await redis.exists(...allAccessKeys)).toBe(4);
  expect((await store.revokeOnReplay(first.refreshToken, family.clientId)).kind).toBe("revoked");
  expect(await redis.exists(keys.accessHistory, ...allAccessKeys)).toBe(0);
});

test("idempotently drains surviving rfam_at after an old-pod revocation and reports corrupt rfam_at after revoking current tokens", async () => {
  const oldRevoked = await fixture(0);
  const second = oldRevoked.candidate(oldRevoked.first.refreshToken);
  expect((await oldRevoked.store.rotateOrClaimGrace(second)).kind).toBe("rotated");
  const rawFamily = JSON.parse((await oldRevoked.redis.get(oldRevoked.keys.family)) ?? "{}") as Record<string, unknown>;
  await oldRevoked.redis.set(oldRevoked.keys.family, JSON.stringify({ ...rawFamily, status: "revoked" }), "KEEPTTL");
  await oldRevoked.redis.del(
    oldRevoked.keys.refresh(second.newRefreshToken),
    oldRevoked.keys.access(second.gracePayload.accessToken),
  );
  expect(
    await oldRevoked.redis.exists(oldRevoked.keys.accessHistory, oldRevoked.keys.access(oldRevoked.first.accessToken)),
  ).toBe(2);
  expect(await oldRevoked.store.inspect(oldRevoked.first.refreshToken, oldRevoked.family.clientId)).toMatchObject({
    kind: "family_revoked",
  });
  expect(await oldRevoked.redis.exists(oldRevoked.keys.accessHistory)).toBe(1);
  expect(await oldRevoked.store.revokeOnReplay(oldRevoked.first.refreshToken, oldRevoked.family.clientId)).toEqual({
    kind: "family_revoked",
    familyId: oldRevoked.family.familyId,
  });
  expect(
    await oldRevoked.redis.exists(oldRevoked.keys.accessHistory, oldRevoked.keys.access(oldRevoked.first.accessToken)),
  ).toBe(0);

  for (const mode of ["corrupt-json", "wrong-type"] as const) {
    const broken = await fixture(0);
    const rotated = broken.candidate(broken.first.refreshToken);
    expect((await broken.store.rotateOrClaimGrace(rotated)).kind).toBe("rotated");
    if (mode === "corrupt-json") {
      await broken.redis.set(broken.keys.accessHistory, "{broken", "KEEPTTL");
    } else {
      await broken.redis.del(broken.keys.accessHistory);
      await broken.redis.rpush(broken.keys.accessHistory, "unexpected-list");
    }
    const rotateFailure = await captureRejection(
      broken.store.rotateOrClaimGrace(broken.candidate(rotated.newRefreshToken)),
    );
    expect(rotateFailure).toBeInstanceOf(RefreshTokenStateUnavailableError);
    expect(rotateFailure).toMatchObject({ outcome: "corrupt" });
    expect((await broken.store.inspect(rotated.newRefreshToken, broken.family.clientId)).kind).toBe("active");

    const revokeFailure = await captureRejection(broken.store.revokeFamily(broken.family.familyId));
    expect(revokeFailure).toBeInstanceOf(RefreshTokenStateUnavailableError);
    expect(revokeFailure).toMatchObject({ outcome: "corrupt" });
    expect(
      await broken.redis.exists(
        broken.keys.accessHistory,
        broken.keys.refresh(rotated.newRefreshToken),
        broken.keys.access(rotated.gracePayload.accessToken),
      ),
    ).toBe(0);
    expect(await broken.store.inspect(rotated.newRefreshToken, broken.family.clientId)).toMatchObject({
      kind: "missing",
    });
    expect(await broken.store.inspect(broken.first.refreshToken, broken.family.clientId)).toMatchObject({
      kind: "family_revoked",
    });
  }
});
