import { describe, expect, mock, test } from "bun:test";
import { publication } from "../../__tests__/document-fixture";
import type { DocumentBuildResult } from "../../build/document-builder.service";
import { createUserDocumentPostgresGate } from "../user-document-readiness";

const observedAt = new Date("2026-08-22T04:00:00.000Z");

describe("version-independent User Document readiness gates", () => {
  for (const kind of ["postgres"] as const) {
    test(`${kind} rejects invalid batch sizes and malformed inventory pages`, async () => {
      for (const batchSize of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        const error = await inventoryGate([])
          .verify({ batchSize })
          .catch((error: unknown) => error);
        expect(error).toBeInstanceOf(RangeError);
      }
      for (const ids of [[2, 1], [1, 1], [0], [1.5], [Number.MAX_SAFE_INTEGER + 1], [1, 2, 3]]) {
        const error = await inventoryGate(ids)
          .verify({ batchSize: 2 })
          .catch((error: unknown) => error);
        expect(error).toBeInstanceOf(Error);
      }
    });

    test(`${kind} detects an incomplete scan and accepts a complete multipage inventory`, async () => {
      const incomplete = await inventoryGate([1], 2).verify({ batchSize: 2 });
      expect(incomplete.failures).toEqual([{ code: "verified-user-count-mismatch", count: 1, samples: [] }]);
      const complete = await inventoryGate([1, 2, 3], 3, true).verify({ batchSize: 2 });
      expect(complete.status).toBe("passed");
      expect(complete.counts.verifiedUsers).toBe(3);
    });

    test(`${kind} rejects a page that repeats an earlier cursor`, async () => {
      const error = await inventoryGate([1, 2], 4)
        .verify({ batchSize: 2 })
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
    });
  }

  test("pins the PostgreSQL gate version in composition and rebuilds every profile", async () => {
    const stored = publication(1, "3");
    const expected = {
      ...stored,
      document: { ...stored.document, name: "Current name" },
    };
    const rebuildExpected = mock(async () => [built(expected)]);
    const gate = createUserDocumentPostgresGate({
      schemaVersion: 1,
      repository: {
        readVerificationSummary: mock(async () => summary(1)),
        scanPage: mock(async ({ afterUserId }: { afterUserId: number }) =>
          afterUserId === 0 ? [pageRow(stored)] : [],
        ),
        rebuildExpected,
      },
      clock: { nowDate: () => observedAt },
    });

    const report = await gate.verify({ batchSize: 100 });

    expect(rebuildExpected).toHaveBeenCalledWith([stored], observedAt, undefined);
    expect(report).toEqual({
      version: 1,
      gate: "postgres",
      verifiedAt: observedAt.toISOString(),
      status: "failed",
      counts: { users: 1, documents: 1, verifiedUsers: 1, deletedUsers: 0, tombstones: 0, placeholders: 0 },
      failures: [
        {
          code: "document-authoritative-mismatch",
          count: 1,
          samples: ["user:1"],
        },
      ],
    });
  });

  test("fails the complete inventory when profile counts or orphan rows disagree", async () => {
    const stored = publication(1, "3");
    const gate = createUserDocumentPostgresGate({
      schemaVersion: 1,
      repository: {
        readVerificationSummary: mock(async () => ({
          ...summary(2),
          userCount: 1,
          orphanDocumentCount: 1,
        })),
        scanPage: mock(async ({ afterUserId }: { afterUserId: number }) =>
          afterUserId === 0 ? [pageRow(stored)] : [],
        ),
        rebuildExpected: mock(async () => [built(stored)]),
      },
      clock: { nowDate: () => observedAt },
    });

    const report = await gate.verify({ batchSize: 100 });

    expect(report.failures).toEqual([
      { code: "document-count-mismatch", count: 1, samples: [] },
      { code: "document-subject-count-mismatch", count: 1, samples: [] },
      { code: "document-subject-not-unique", count: 1, samples: [] },
      { code: "orphan-document", count: 1, samples: [] },
    ]);
  });

  test.each([
    { label: "missing result", results: [] },
    { label: "wrong user", results: [built(publication(2, "3"))] },
    { label: "wrong version", results: [built(publication(1, "4"))] },
    {
      label: "inconsistent document identity",
      results: [{ ...built(publication(1, "3")), document: publication(2, "3") }],
    },
  ])("rejects an authoritative rebuild with $label", async ({ results }) => {
    const stored = publication(1, "3");
    const gate = postgresGateWithResults(stored, results);
    const error = await gate.verify({ batchSize: 1 }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
  });

  test("propagates unexpected per-user build failures without returning a data failure report", async () => {
    const stored = publication(1, "3");
    const failure = new Error("Unexpected assembler failure");
    const gate = postgresGateWithResults(stored, [
      { userId: stored.userId, sourceVersion: stored.sourceVersion, status: "failed", error: failure },
    ]);
    const error = await gate.verify({ batchSize: 1 }).catch((error: unknown) => error);
    expect(error).toBe(failure);
  });

  for (const kind of ["postgres"] as const) {
    for (const stage of ["before-start", "summary", "scan", "build"]) {
      test(`${kind} stops after cancellation at ${stage} without starting subsequent I/O`, async () => {
        const controller = new AbortController();
        const reason = new Error("Verification cancelled");
        const calls: string[] = [];
        function visit(name: string) {
          calls.push(name);
          if (stage === name) controller.abort(reason);
        }
        const gate = inventoryGate([1, 2, 3], 3, true, visit);
        if (stage === "before-start") controller.abort(reason);
        const error = await gate.verify({ batchSize: 2, signal: controller.signal }).catch((error: unknown) => error);
        expect(error).toBe(reason);
        if (stage === "before-start") expect(calls).toEqual([]);
        else {
          expect(calls.at(-1)).toBe(stage);
          expect(calls.filter((call) => call === "scan").length).toBeLessThanOrEqual(1);
        }
      });
    }
  }
});

function inventoryGate(ids: number[], count = ids.length, paginate = false, visit: (stage: string) => void = () => {}) {
  const profiles = ids.map((id) => publication(id, "3"));
  const inventory = {
    async readVerificationSummary() {
      visit("summary");
      return summary(count);
    },
    async scanPage({ afterUserId, limit }: { afterUserId: number; limit: number }) {
      visit("scan");
      return (paginate ? profiles.filter((profile) => profile.userId > afterUserId).slice(0, limit) : profiles).map(
        pageRow,
      );
    },
  };
  return createUserDocumentPostgresGate({
    schemaVersion: 1,
    repository: {
      ...inventory,
      async rebuildExpected(profiles) {
        visit("build");
        return profiles.map(built);
      },
    },
    clock: { nowDate: () => observedAt },
  });
}

function built(document: ReturnType<typeof publication>) {
  return { userId: document.userId, sourceVersion: document.sourceVersion, status: "built" as const, document };
}

function postgresGateWithResults(
  stored: ReturnType<typeof publication>,
  results: readonly DocumentBuildResult<ReturnType<typeof publication>>[],
) {
  return createUserDocumentPostgresGate({
    schemaVersion: 1,
    clock: { nowDate: () => observedAt },
    repository: {
      readVerificationSummary: async () => summary(1),
      scanPage: async () => [pageRow(stored)],
      rebuildExpected: async () => [...results],
    },
  });
}

function summary(count: number) {
  return {
    userCount: count,
    documentCount: count,
    documentSubjectCount: count,
    distinctDocumentSubjectCount: count,
    orphanDocumentCount: 0,
    missingConstraints: [],
    deletedUsers: 0,
    tombstones: 0,
    placeholders: 0,
  };
}

function pageRow(currentDocument: ReturnType<typeof publication>) {
  return {
    userId: currentDocument.userId,
    subjectIdentifier: currentDocument.subjectIdentifier,
    currentDocument,
    backfillCompleted: true,
    documentIssue: null,
  };
}
