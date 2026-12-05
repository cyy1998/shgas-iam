import { expect, test } from "bun:test";
import { factsRecord } from "@backend/documents/core/user/__tests__/document-fixture";
import { createRedisTestHarness } from "../support/redis-test-harness";

test("writes a 30-second cache entry and invalidates it across Redis clients", async () => {
  const harness = createRedisTestHarness();
  try {
    const scope = await harness.createScope();
    const record = factsRecord(1, "9007199254740993");
    await scope.firstCache.write(record);
    expect(await scope.readPublishedUserDocumentRecord(record.subjectIdentifier)).toEqual(record);
    const ttl = await scope.readPublishedUserDocumentTtl(record.subjectIdentifier);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30_000);

    await scope.secondCache.invalidate(record.subjectIdentifier);
    const stored = await scope.firstCache.read(record.subjectIdentifier);
    expect(stored).toBeNull();
  } finally {
    await harness.close();
  }
});
