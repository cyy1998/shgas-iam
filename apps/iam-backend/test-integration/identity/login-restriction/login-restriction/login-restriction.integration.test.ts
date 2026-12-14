import { beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { LoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import { createLoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import {
  clearLoginStateInTx,
  createPostgresLoginRestrictionStore,
} from "@backend/identity/login-restriction/postgres-login-restriction-store";
import { loginFailureEvents } from "@backend/platform/db/schema/public";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { createDeferredLatch, releaseTogether } from "@iam/test-support/assertions";

const harness = useDrizzlePostgresTestHarness();
let writer: LoginRestriction;
let observer: LoginRestriction;
beforeEach(async () => {
  const { db } = harness();
  await seedUser(db, { id: 1001 });
  const create = () =>
    createLoginRestriction({
      clock: { now: Date.now },
      random: { uuid: randomUUID },
      store: createPostgresLoginRestrictionStore(db),
    });
  writer = create();
  observer = create();
});
test("clearing login state for an absent user is idempotent", async () => {
  const { db } = harness();
  expect(await db.transaction((tx) => clearLoginStateInTx(tx, 1001 + 1))).toEqual({
    changed: false,
    restriction: null,
  });
});
async function recordFailures(userId: number, count = 5) {
  for (let attempt = 0; attempt < count; attempt += 1) {
    await writer.recordFailure({ triggerMethod: "password", userId });
  }
}

describe("LoginRestriction PostgreSQL contract", () => {
  test("independent clients count mixed failures once and create one restriction at the threshold", async () => {
    await recordFailures(1001, 4);
    const inputs = [
      { triggerMethod: "password" as const, userId: 1001 },
      { triggerMethod: "mobile" as const, userId: 1001 },
    ];
    const results = await releaseTogether([
      () => writer.recordFailure(inputs[0]!),
      () => observer.recordFailure(inputs[1]!),
    ]);
    expect(results.map((result) => result.failureCount).sort()).toEqual([5, 6]);
    expect(results.filter((result) => result.newlyRestricted)).toHaveLength(1);
    const thresholdIndex = results.findIndex((result) => result.failureCount === 5);
    const threshold = results[thresholdIndex]!;
    expect(threshold).toMatchObject({ newlyRestricted: true, remainingAttempts: 0 });
    const restriction = await observer.getRestriction(1001);
    expect(restriction).toEqual({
      cause: "too_many_login_failures",
      remainingSeconds: expect.any(Number),
      restrictedUntil: expect.any(Number),
      triggerMethod: inputs[thresholdIndex]!.triggerMethod,
      userId: 1001,
    });
    expect(restriction?.remainingSeconds).toBeGreaterThan(
      SYSTEM_CONFIG_DEFAULTS.login_restriction.restrictionDurationSeconds - 4,
    );
    const inventory = await observer.listRestrictions({ limit: 1, offset: 0 });
    expect(inventory).toMatchObject({
      items: [{ userId: 1001, triggerMethod: inputs[thresholdIndex]!.triggerMethod }],
      total: 1,
    });
  });

  test("the sixth failure keeps the original restriction deadline and trigger", async () => {
    await recordFailures(1001);
    const before = await writer.getRestriction(1001);
    const result = await observer.recordFailure({ triggerMethod: "mobile", userId: 1001 });
    expect(result).toMatchObject({
      failureCount: 6,
      newlyRestricted: false,
      restriction: { restrictedUntil: before?.restrictedUntil, triggerMethod: "password" },
    });
  });
  test("clear removes restriction, and history, allowing immediate counting from one", async () => {
    await recordFailures(1001);
    const cleared = await observer.clearLoginState(1001);
    expect(cleared).toMatchObject({
      changed: true,
      failureStateCleared: true,
      restriction: { cause: "too_many_login_failures", triggerMethod: "password", userId: 1001 },
    });
    expect(await harness().db.$count(loginFailureEvents)).toBe(0);
    const repeated = await writer.clearLoginState(1001);
    expect(repeated).toEqual({ changed: false, failureStateCleared: true, restriction: null });
    const next = await writer.recordFailure({ triggerMethod: "mobile", userId: 1001 });
    expect(next).toEqual({ failureCount: 1, newlyRestricted: false, remainingAttempts: 4, restriction: null });
  });

  test("a concurrent clear and failure produce a legal serial outcome", async () => {
    await recordFailures(1001, 4);
    const start = createDeferredLatch();
    const clear = start.wait().then(() => writer.clearLoginState(1001));
    const failure = start.wait().then(() => observer.recordFailure({ triggerMethod: "mobile", userId: 1001 }));
    start.release();
    const [clearedState, recordedFailure] = await Promise.all([clear, failure]);
    if (recordedFailure.failureCount === 5) {
      expect(recordedFailure.newlyRestricted).toBe(true);
      expect(clearedState.changed).toBe(true);
    } else {
      expect(recordedFailure).toEqual({
        failureCount: 1,
        newlyRestricted: false,
        remainingAttempts: 4,
        restriction: null,
      });
      expect(clearedState.changed).toBe(false);
    }
    expect(await harness().db.$count(loginFailureEvents)).toBe(recordedFailure.failureCount === 5 ? 0 : 1);
    expect(await observer.getRestriction(1001)).toBeNull();
  });
});
