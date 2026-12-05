import { expect, mock, test } from "bun:test";
import { UserStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { SubjectAccessUnavailableError } from "../errors";
import { createSubjectAccessStore } from "../store";

const subjectIdentifier = "10000000-0000-4000-8000-000000000001";
const otherSubjectIdentifier = "10000000-0000-4000-8000-000000000002";
const key = `iam:subject-access:v1:${subjectIdentifier}`;
const enabled = { kind: "present" as const, enabled: true, accessVersion: 2 };
const cachedEnabled = { kind: "present" as const, subjectIdentifier, enabled: true, accessVersion: 2 };

function fixture() {
  const get = mock(async (_key: string): Promise<string | null> => null);
  const set = mock(async (_key: string, _value: string, _expiry: "EX", _ttlSeconds: number) => "OK");
  const del = mock(async (_key: string) => 1);
  const limit = mock(async (_limit: number) => [{ status: UserStatus.Enable, isDelete: false, accessVersion: 2 }]);
  const select = mock(() => ({ from: () => ({ where: () => ({ limit }) }) }));
  const warn = mock();
  const store = createSubjectAccessStore({
    db: { select } as never,
    redis: { get, set, del },
    logger: { warn },
  });
  return { store, get, del, set, limit, select, warn };
}

test("fills the cache on miss with a 15-second TTL and serves valid cache hits", async () => {
  const { store, get, select, set } = fixture();
  expect(await store.read(subjectIdentifier)).toEqual(enabled);
  expect(set).toHaveBeenCalledWith(key, JSON.stringify(cachedEnabled), "EX", 15);
  get.mockResolvedValue(JSON.stringify(cachedEnabled));
  expect(await store.read(subjectIdentifier)).toEqual(enabled);
  expect(select).toHaveBeenCalledTimes(1);
});

test("replaces corrupt data with the current PostgreSQL record and caches absent subjects", async () => {
  const { store, get, del, limit, set } = fixture();
  get.mockResolvedValue('{"kind":"present","enabled":true,"accessVersion":0}');
  limit.mockResolvedValue([]);
  expect(await store.read(subjectIdentifier)).toEqual({ kind: "absent" });
  expect(del).toHaveBeenCalledWith(key);
  expect(set).toHaveBeenCalledWith(key, '{"kind":"absent"}', "EX", 15);
});

test("falls back to PostgreSQL during a Redis outage and reports only PostgreSQL unavailability", async () => {
  const { store, get, set, del, limit, warn } = fixture();
  const redisError = new Error("Redis unavailable");
  get.mockRejectedValue(redisError);
  set.mockRejectedValue(redisError);
  del.mockRejectedValue(redisError);
  limit.mockResolvedValue([{ status: UserStatus.Enable, isDelete: true, accessVersion: 3 }]);
  expect(await store.read(subjectIdentifier)).toEqual({
    kind: "present",
    enabled: false,
    accessVersion: 3,
  });
  await store.invalidate(subjectIdentifier);
  expect(warn).toHaveBeenCalledTimes(1);

  const pgError = new Error("PostgreSQL unavailable");
  limit.mockRejectedValue(pgError);
  const error = await captureRejection(store.read(subjectIdentifier));
  expect(error).toBeInstanceOf(SubjectAccessUnavailableError);
  expect(error).toMatchObject({ cause: pgError });
});

test("rejects cached records bound to another subjectIdentifier and reloads from PostgreSQL", async () => {
  const { store, get, del, set } = fixture();
  get.mockResolvedValue(
    JSON.stringify({ kind: "present", subjectIdentifier: otherSubjectIdentifier, enabled: true, accessVersion: 9 }),
  );
  expect(await store.read(subjectIdentifier)).toEqual(enabled);
  expect(del).toHaveBeenCalledWith(key);
  expect(set).toHaveBeenCalledWith(key, JSON.stringify(cachedEnabled), "EX", 15);
});
