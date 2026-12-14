import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { inspect, issueFamily, rotateOrClaimGrace } from "@backend/identity/refresh-token-family/postgres-store";
import { createUserSession, openClientSession, verifyAccessToken } from "@backend/identity/session-kernel/postgres";
import { accessTokens, refreshTokenFamilies, refreshTokens } from "@backend/platform/db/schema/public";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { releaseTogether } from "@iam/test-support/assertions";
import { z } from "zod";

const pg = useDrizzlePostgresTestHarness();
const protocol = "custom_sso" as const;
const clientCode = "app";
async function setup() {
  const { db } = pg();
  const user = await seedUser(db);
  const session = await createUserSession(db, { userId: user.id, ttlSeconds: 600, amr: ["pwd"] });
  if (!session) throw new Error("Missing user session");
  const { userSessionId } = session.record;
  const opened = await openClientSession(db, { userSessionId, clientCode, protocol, ttlSeconds: 300 });
  if (!opened) throw new Error("Missing client session");
  const oldRefreshToken = randomUUID();
  const family = await issueFamily(db, {
    userSessionId,
    clientSessionId: opened.record.clientSessionId,
    clientCode,
    protocol,
    ttlSeconds: 180,
    refreshToken: oldRefreshToken,
  });
  if (family.kind !== "issued") throw new Error("Missing refresh family");
  const { familyId } = family;
  function rotate(graceWindowMs: number, fingerprint = "request") {
    const newRefreshToken = randomUUID();
    const access = { protocol, bearer: randomUUID(), ttlSeconds: 120 };
    return rotateOrClaimGrace(db, {
      familyId,
      clientCode,
      oldRefreshToken,
      newRefreshToken,
      access,
      clientTtlSeconds: 300,
      refreshTtlSeconds: 180,
      graceWindowMs,
      graceFingerprint: fingerprint,
      gracePayload: { sid: access.bearer, refreshToken: newRefreshToken },
      gracePayloadSchema: z.object({ sid: z.string(), refreshToken: z.string() }),
    });
  }
  return { db, oldRefreshToken, rotate };
}

test.each([0, 5000])("ten Custom SSO presentations create one successor with %i ms grace", async (grace) => {
  const { db, rotate, oldRefreshToken } = await setup();
  const results = await releaseTogether(Array.from({ length: 10 }, () => () => rotate(grace)));
  const winners = results.filter((r) => r.kind === "rotated");
  expect(winners).toHaveLength(1);
  const [winner] = winners;
  if (!winner) throw new Error("No winning refresh");
  expect(await db.$count(refreshTokens)).toBe(2);
  const rows = [
    await db.select().from(accessTokens),
    await db.select().from(refreshTokenFamilies),
    await db.select().from(refreshTokens),
  ];
  for (const secret of [oldRefreshToken, winner.payload.sid, winner.payload.refreshToken])
    expect(JSON.stringify(rows)).not.toContain(secret);
  const active = await verifyAccessToken(db, { protocol, bearer: winner.payload.sid });
  if (grace) {
    expect(results.filter((r) => r.kind === "grace_hit")).toHaveLength(9);
    for (const row of results) if (row.kind === "grace_hit") expect(row.payload).toEqual(winner.payload);
    expect(active).not.toBeNull();
    expect((await rotate(grace, "different")).kind).toBe("grace_conflict");
    expect((await inspect(db, winner.payload.refreshToken, "other")).kind).toBe("mismatch");
  } else {
    expect(results.some((r) => r.kind === "replayed")).toBe(true);
    expect(active).toBeNull();
  }
});
