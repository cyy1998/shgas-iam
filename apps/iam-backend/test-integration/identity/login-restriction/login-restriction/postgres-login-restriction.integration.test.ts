import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  clearLoginStateInTx,
  createPostgresLoginRestrictionStore,
} from "@backend/identity/login-restriction/postgres-login-restriction-store";
import { createSourceUnitOfWork } from "@backend/platform/db";
import { auditLogs, loginFailureEvents, loginRestrictions } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedUser } from "@backend/platform/db/testing/seed";
import { captureRejection, releaseTogether } from "@iam/test-support/assertions";
import { eq, sql } from "drizzle-orm";

const harness = useDrizzlePostgresTestHarness({ client: { onnotice: () => {} } });
const config = { failureThreshold: 3, failureWindowSeconds: 60, restrictionDurationSeconds: 120 };

function failure(userId: number, triggerMethod: "password" | "mobile" = "password") {
  return { userId, triggerMethod, config, failureMember: randomUUID() };
}

test("only failures inside the sliding window count and an active restriction keeps its trigger and deadline", async () => {
  const { db } = harness();
  const store = createPostgresLoginRestrictionStore(db);
  const { id } = await seedUser(db);
  await db.insert(loginFailureEvents).values([
    { userId: id, occurredAt: sql`now() - interval '2 minutes'`, expiresAt: sql`now() - interval '1 minute'` },
    { userId: id, occurredAt: sql`now() - interval '10 seconds'`, expiresAt: sql`now() + interval '50 seconds'` },
  ]);
  expect(await store.recordFailure(failure(id))).toEqual({
    failureCount: 2,
    newlyRestricted: false,
    restriction: null,
  });
  const third = await store.recordFailure(failure(id, "mobile"));
  expect(third).toMatchObject({
    failureCount: 3,
    newlyRestricted: true,
    restriction: { triggerMethod: "mobile", userId: id, remainingMilliseconds: 120000 },
  });
  expect(await store.recordFailure(failure(id))).toMatchObject({
    failureCount: 4,
    newlyRestricted: false,
    restriction: { triggerMethod: "mobile", restrictedUntil: third.restriction?.restrictedUntil },
  });
  await db.update(loginRestrictions).set({ restrictedUntil: sql`now() - interval '1 second'` });
  expect(await store.getRestriction(id)).toBeNull();
  expect(await store.recordFailure(failure(id))).toMatchObject({
    failureCount: 5,
    newlyRestricted: true,
    restriction: { triggerMethod: "password" },
  });
  expect(await store.clearLoginState(id)).toMatchObject({ changed: true, restriction: { userId: id } });
  expect(await store.recordFailure(failure(id))).toEqual({
    failureCount: 1,
    newlyRestricted: false,
    restriction: null,
  });
  expect(await store.clearLoginState(id)).toEqual({ changed: false, restriction: null });
  expect(await db.$count(loginFailureEvents)).toBe(0);
});

test("concurrent failures serialize the threshold transition once per user", async () => {
  const { db } = harness();
  const store = createPostgresLoginRestrictionStore(db);
  const { id } = await seedUser(db);
  const results = await releaseTogether(
    Array.from({ length: 30 }, (_, n) => () => store.recordFailure(failure(id, n % 2 ? "mobile" : "password"))),
  );
  expect(results.map((row) => row.failureCount).sort((a, b) => a - b)).toEqual(
    Array.from({ length: 30 }, (_, n) => n + 1),
  );
  expect(results.filter((row) => row.newlyRestricted).map((row) => row.failureCount)).toEqual([3]);
  expect(results.filter((row) => row.restriction)).toHaveLength(28);
  expect(new Set(results.flatMap((row) => (row.restriction ? [row.restriction.restrictedUntil] : []))).size).toBe(1);
});

test("restriction pages use the server clock, latest expiry first, including totals beyond the end", async () => {
  const { db } = harness();
  const store = createPostgresLoginRestrictionStore(db);
  const users = await Promise.all([seedUser(db), seedUser(db), seedUser(db)]);
  await db.insert(loginRestrictions).values(
    users.map(({ id }, index) => ({
      userId: id,
      triggerMethod: "mobile",
      restrictedUntil: sql`now()+${index - 1} * interval '1 minute' + interval '30 seconds'`,
    })),
  );
  expect(await store.listRestrictions({ offset: 0, limit: 1 })).toMatchObject({
    total: 2,
    items: [{ userId: users[2].id }],
  });
  expect(await store.listRestrictions({ offset: 1, limit: 1 })).toMatchObject({
    total: 2,
    items: [{ userId: users[1].id }],
  });
  expect(await store.listRestrictions({ offset: 2, limit: 1 })).toEqual({ total: 2, items: [] });
  expect(await store.clearLoginState(users[0].id)).toEqual({ changed: false, restriction: null });
});

test("a source command releases restriction, clears failures and writes the audit together or rolls all three back", async () => {
  const { db } = harness();
  const store = createPostgresLoginRestrictionStore(db);
  const { id } = await seedUser(db);
  for (let i = 0; i < 3; i++) await store.recordFailure(failure(id));
  const unit = createSourceUnitOfWork(db, { warn: () => {} });
  const rollback = new Error("rollback");
  const clear = (abort: boolean) =>
    unit.transaction(async ({ db: tx }) => {
      const result = await clearLoginStateInTx(tx, id);
      await tx.insert(auditLogs).values({
        action: "release",
        actorType: "user",
        targetType: "user",
        targetId: id,
        sourceApp: "admin",
        outcome: "success",
        details: {},
      });
      if (abort) throw rollback;
      return result;
    });
  expect(await captureRejection(clear(true))).toBe(rollback);
  expect(await store.getRestriction(id)).not.toBeNull();
  expect(await db.$count(loginFailureEvents)).toBe(3);
  expect(await db.$count(auditLogs)).toBe(0);
  expect(await clear(false)).toMatchObject({ changed: true, restriction: { userId: id } });
  expect(await store.getRestriction(id)).toBeNull();
  expect(await db.$count(loginFailureEvents)).toBe(0);
  expect(await db.$count(auditLogs, eq(auditLogs.targetId, id))).toBe(1);
});
