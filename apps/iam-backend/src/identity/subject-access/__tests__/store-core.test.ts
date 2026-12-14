import { expect, mock, test } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
import { createSubjectAccessStoreCore } from "../internal/store-core";
import { createSubjectAccessOperations } from "../operation";

const subjectIdentifier = "10000000-0000-4000-8000-000000000001";
const enabled = { kind: "present" as const, enabled: true, accessVersion: 2 };

function fixture() {
  const records = new Map<string, string>();
  const sourceReader = mock(async () => enabled);
  const cache = {
    read: mock(async (key: string) => records.get(key) ?? null),
    write: mock(async (key: string, value: string) => {
      records.set(key, value);
    }),
    invalidate: mock(async (key: string) => {
      records.delete(key);
    }),
  };
  const store = createSubjectAccessStoreCore({ sourceReader, cache });
  return { store, records, sourceReader, cache };
}

test("a miss fills the cache and a hit does not need the source", async () => {
  const { store, sourceReader } = fixture();
  expect(await store.read(subjectIdentifier)).toEqual(enabled);
  sourceReader.mockRejectedValue(new Error("offline"));
  expect(await store.read(subjectIdentifier)).toEqual(enabled);
  expect(sourceReader).toHaveBeenCalledTimes(1);
});

test("invalid versions are evicted and the repaired record denies older sessions", async () => {
  const { store, records, cache, sourceReader } = fixture();
  records.set(subjectIdentifier, JSON.stringify({ ...enabled, subjectIdentifier, accessVersion: 0 }));
  const operations = createSubjectAccessOperations({ store });
  const failure = await captureRejection(
    operations.run((op) =>
      op.acquireForSession({
        subjectIdentifier,
        principalSessionId: "stale",
        subjectContext: JSON.stringify({ version: 1, subjectIdentifier, accessVersion: 1 }),
      }),
    ),
  );
  expect(failure).toMatchObject({ reason: "session_generation_stale" });
  expect(cache.invalidate).toHaveBeenCalledWith(subjectIdentifier);
  expect(await store.read(subjectIdentifier)).toEqual(enabled);
  expect(sourceReader).toHaveBeenCalledTimes(1);
});

test("a cache outage still allows access decisions from the source", async () => {
  const { store, cache } = fixture();
  const offline = new Error("offline");
  cache.read.mockRejectedValue(offline);
  cache.write.mockRejectedValue(offline);
  cache.invalidate.mockRejectedValue(offline);
  await store.invalidate(subjectIdentifier);
  expect(await store.read(subjectIdentifier)).toEqual(enabled);
});
