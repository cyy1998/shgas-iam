import { expect, mock, test } from "bun:test";
import type { DocumentFactsCacheRecord } from "@backend/documents/core/user/subject-facts";
import { createSubjectFactsReader } from "@backend/documents/core/user/subject-facts";
import { createSubjectAccessOperations, SubjectAccessPermissionRequiredError } from "@backend/identity/subject-access";
import { userDocuments } from "@backend/platform/db/schema/public";
import type { ResolveClientSubjectInput } from "@iam/contracts-core/subject-projection";
import {
  createPermittedClientSubjectProjectionService,
  SUBJECT_CLAIM_CATALOG,
  SubjectProjectionNotReadyError,
} from "@iam/contracts-core/subject-projection";
import { captureRejection } from "@iam/test-support/assertions";
import type { SubjectFactsReaderObservation } from "../subject-facts-observability.contract";

const SUBJECT_IDENTIFIER = "46739d0b-cdda-48f5-af1f-1f90e2d81169";

function createPermittedProjectionFixture(
  options: Omit<Parameters<typeof createPermittedClientSubjectProjectionService>[0], "assertPermission">,
) {
  const operations = createSubjectAccessOperations({
    store: {
      async read(subjectIdentifier) {
        if (subjectIdentifier !== SUBJECT_IDENTIFIER) throw new Error("unexpected subject in projection fixture");
        return { kind: "present" as const, userId: 1, enabled: true, accessVersion: 1 };
      },
    },
  });
  return {
    async resolve(input: ResolveClientSubjectInput) {
      return await operations.run(async (operation) => {
        await operation.acquireForLogin(input.subjectIdentifier);
        const permission = operation.requirePermission(input.subjectIdentifier);
        const projection = createPermittedClientSubjectProjectionService({
          ...options,
          assertPermission(value, subjectIdentifier) {
            if (operation.requirePermission(subjectIdentifier) !== value)
              throw new SubjectAccessPermissionRequiredError();
          },
        });
        return await projection.resolve(input, permission);
      });
    },
  };
}

const projectionInput: ResolveClientSubjectInput = {
  subjectIdentifier: SUBJECT_IDENTIFIER,
  clientCode: "console",
  selection: { catalogVersion: SUBJECT_CLAIM_CATALOG.version, optionalClaims: ["profile:name", "iam:authorization"] },
};

function readerFixture({
  read,
  load = async (): Promise<unknown[]> => [],
  publish = async () => ({ status: "published" as const }),
  now = () => 100,
}: {
  read: () => Promise<string | null>;
  load?: () => Promise<unknown[]>;
  publish?: Parameters<typeof createSubjectFactsReader>[0]["cache"]["write"];
  now?: () => number;
}) {
  const limit = mock(load);
  const select = mock(() => ({
    from(table: unknown) {
      expect(table).toBe(userDocuments);
      return { where: () => ({ limit }) };
    },
  }));
  const refill = mock(publish);
  const observations: SubjectFactsReaderObservation[] = [];
  const reader = createSubjectFactsReader({
    db: { select } as never,
    cache: { read, write: refill },
    clock: { now },
    observability: { record: (observation) => observations.push(observation) },
  });
  const projection = createPermittedProjectionFixture({ subjectFacts: reader });
  return { reader, projection, limit, select, refill, observations };
}

function facts(version: string) {
  return {
    subjectIdentifier: SUBJECT_IDENTIFIER,
    sourceVersion: version,
    profile: { username: "alice", name: "Alice", phone: "13800138000" },
    employments: [],
  };
}

const authorization = { employments: [], roles: [] };

test("a cache hit supplies Facts and authorization and records only bounded diagnostics", async () => {
  const times = [100, 107];
  const { reader, projection, select, refill, observations } = readerFixture({
    read: async () => JSON.stringify(cacheRecord("7")),
    now: () => times.shift() ?? 107,
  });
  expect(await reader.read(SUBJECT_IDENTIFIER)).toEqual(facts("7"));
  expect(observations).toEqual([{ operation: "cache-read", outcome: "hit", durationMs: 7 }]);
  const result = await projection.resolve({
    ...projectionInput,
    selection: { catalogVersion: SUBJECT_CLAIM_CATALOG.version, optionalClaims: ["iam:authorization"] },
  });
  expect(result).toEqual({ subjectIdentifier: SUBJECT_IDENTIFIER, authorization });
  expect(select).not.toHaveBeenCalled();
  expect(refill).not.toHaveBeenCalled();
});

test.each([
  ["malformed record", "{not-json"],
  [
    "record for a different subject",
    JSON.stringify({ ...cacheRecord("7"), subjectIdentifier: "f81d4fae-7dec-4f9f-a847-76c5d8b55232" }),
  ],
] as const)("%s reloads one publication and refills the cache", async (_, cached) => {
  const { reader, select, limit, refill, observations } = readerFixture({
    read: async () => cached,
    load: async () => [profileRow("8")],
  });
  expect(await reader.read(SUBJECT_IDENTIFIER)).toEqual(facts("8"));
  expect(select).toHaveBeenCalledTimes(1);
  expect(limit).toHaveBeenCalledTimes(1);
  expect(limit).toHaveBeenCalledWith(1);
  expect(refill).toHaveBeenCalledWith(cacheRecord("8"));
  expect(observations).toEqual([
    { operation: "cache-read", outcome: "invalid", durationMs: 0 },
    { operation: "document-load", outcome: "ready", durationMs: 0 },
  ]);
});

test("concurrent cache misses share one PostgreSQL read and one CAS refill", async () => {
  const { reader, select, refill, observations } = readerFixture({
    read: async () => null,
    load: async () => [profileRow("9")],
  });
  const count = 16;
  const snapshots = await Promise.all(Array.from({ length: count }, () => reader.read(SUBJECT_IDENTIFIER)));
  expect(snapshots).toEqual(Array.from({ length: count }, () => facts("9")));
  expect(select).toHaveBeenCalledTimes(1);
  expect(refill).toHaveBeenCalledTimes(1);
  const expected = [
    [{ operation: "cache-read", outcome: "miss", durationMs: 0 }, count],
    [{ operation: "document-load", outcome: "ready", durationMs: 0 }, 1],
    [{ operation: "single-flight-wait", outcome: "joined", durationMs: 0 }, count - 1],
  ] as const satisfies readonly (readonly [SubjectFactsReaderObservation, number])[];
  for (const [event, expectedCount] of expected) {
    expect(observations.filter((row) => row.operation === event.operation)).toEqual(
      Array.from({ length: expectedCount }, () => event),
    );
  }
});

test.each([
  ["missing row", []],
  ["invalid source version", [{ ...profileRow("10"), sourceVersion: "0" }]],
  ["invalid Subject Facts", [{ ...profileRow("10"), publicEmployments: "legacy" }]],
] as const)("maps an unknown-schema cache and %s to Projection Not Ready", async (_, rows) => {
  const { projection, limit, refill } = readerFixture({
    read: async () => JSON.stringify({ ...cacheRecord("10"), schemaVersion: 999 }),
    load: async () => [...rows],
  });
  expect(await captureRejection(projection.resolve(projectionInput))).toBeInstanceOf(SubjectProjectionNotReadyError);
  expect(limit).toHaveBeenCalledTimes(1);
  expect(refill).not.toHaveBeenCalled();
});

test.each([null, "{broken", JSON.stringify({ ...cacheRecord("8"), schemaVersion: 999 })])(
  "uses published database authorization when the cache is unusable (%s) and refill fails",
  async (cached) => {
    const { projection, limit, refill } = readerFixture({
      read: async () => cached,
      load: async () => [profileRow("8")],
      publish: async () => {
        throw new Error("refill failed");
      },
    });
    expect(await projection.resolve(projectionInput)).toEqual({
      subjectIdentifier: SUBJECT_IDENTIFIER,
      name: "Alice",
      authorization,
    });
    expect(limit).toHaveBeenCalledTimes(1);
    expect(refill).toHaveBeenCalledTimes(1);
  },
);

test("uses PostgreSQL when the Redis read fails", async () => {
  const { reader, refill } = readerFixture({
    read: async () => {
      throw new Error("Redis unavailable");
    },
    load: async () => [profileRow("8")],
  });
  expect(await reader.read(SUBJECT_IDENTIFIER)).toEqual(facts("8"));
  expect(refill).toHaveBeenCalledTimes(1);
});

test("propagates a PostgreSQL read error", async () => {
  const failure = new Error("PostgreSQL unavailable");
  const { reader, refill } = readerFixture({
    read: async () => null,
    load: async () => {
      throw failure;
    },
  });
  expect(await captureRejection(reader.read(SUBJECT_IDENTIFIER))).toBe(failure);
  expect(refill).not.toHaveBeenCalled();
});

function cacheRecord(sourceVersion: string): Extract<DocumentFactsCacheRecord, { kind: "document" }> {
  return {
    kind: "document",
    userId: 1,
    schemaVersion: 2,
    sourceVersion,
    publishedAt: "2026-07-25T10:00:00.000Z",
    subjectIdentifier: SUBJECT_IDENTIFIER,
    facts: { profile: { username: "alice", name: "Alice", phone: "13800138000" }, employments: [] },
  };
}
function profileRow(sourceVersion: string) {
  return {
    userId: 1,
    subjectIdentifier: SUBJECT_IDENTIFIER,
    schemaVersion: 2,
    sourceVersion,
    publishedAt: new Date("2026-07-25T10:00:00.000Z"),
    searchVisible: true,
    username: "alice",
    name: "Alice",
    mobile: "13800138000",
    wxId: null,
    userType: "正式员工",
    status: 1,
    customAttributes: null,
    publicEmployments: [],
    employmentRoles: { global: [], clients: {} },
    responsibilityTargetOrgAttrs: null,
    orgPathCodes: [],
    roleKeys: [],
    jsonNullsAbsent: true,
  };
}
