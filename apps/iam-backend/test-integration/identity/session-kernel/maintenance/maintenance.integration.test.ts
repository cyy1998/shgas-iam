import { expect, test } from "bun:test";
import {
  createSessionInventory,
  createSessionMaintenance,
  createSessionVerifier,
  type SessionInventoryRedis,
} from "@backend/identity/session-kernel/maintenance";
import { createSessionMaintenanceTestFixture } from "@backend/identity/session-kernel/testing";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";

const harness = useExclusiveRedisTestHarness();

test("maintenance clears all owner versions and Redis types using only SCAN and UNLINK", async () => {
  const {
    clients: { redis },
    keyPrefix: namespace,
  } = await harness().openScope("session-maintenance", ["redis"]);
  const fixture = createSessionMaintenanceTestFixture(redis, namespace);
  const targetKeys = await fixture.seedVersionedKeys();
  const sentinel = `${namespace.slice(0, -1)}:unified:v1:untouched`;
  await redis.set(sentinel, "preserved");
  const scanOnly: SessionInventoryRedis = { scan: (...args) => redis.scan(...args) };
  const inventory = createSessionInventory(scanOnly, namespace);
  let cursor = "0";
  let matching = 0;
  do {
    const page = await inventory.inventory({ cursor, limit: 1 });
    expect(page.matching).toBeLessThanOrEqual(1);
    expect(page.unknown).toBe(0);
    matching += page.matching;
    cursor = page.nextCursor;
  } while (cursor !== "0");
  expect(matching).toBe(targetKeys.length);
  const maintenance = createSessionMaintenance({ ...scanOnly, unlink: (...keys) => redis.unlink(...keys) }, namespace);
  let removed = 0;
  do {
    const page = await maintenance.apply({ cursor, limit: 1 });
    expect(page.matching).toBeLessThanOrEqual(1);
    expect(page.unknown).toBe(0);
    removed += page.removed;
    cursor = page.nextCursor;
  } while (cursor !== "0");
  expect(removed).toBe(targetKeys.length);
  const verified = await createSessionVerifier(scanOnly, namespace).verify();
  expect(verified).toEqual({ matching: 0 });
  const preserved = await redis.get(sentinel);
  expect(preserved).toBe("preserved");
});
