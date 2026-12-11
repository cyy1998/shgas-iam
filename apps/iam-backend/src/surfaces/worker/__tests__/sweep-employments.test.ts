import { expect, test } from "bun:test";
import { createSweep } from "@backend/directory/employment/internal/sweep";
import { relations } from "@backend/platform/db/relations";
import { createImmediateUnitOfWork } from "@backend/platform/unit-of-work/testing";
import { EmploymentStatus } from "@iam/contracts-core";
import { drizzle } from "drizzle-orm/postgres-js";

type Transaction = ReturnType<NonNullable<Parameters<typeof createSweep>[1]>>;
type LockedEmployment = NonNullable<Awaited<ReturnType<Transaction["lockEmployment"]>>>;

function fixture() {
  const date = "2026-12-04";
  let now = new Date("2026-12-04T04:00:00Z");
  const employments = new Map<number, LockedEmployment>([
    [1, { id: 1, userId: 101, isDelete: false, status: EmploymentStatus.Enable, startTime: null, endTime: date }],
    [2, { id: 2, userId: 102, isDelete: false, status: EmploymentStatus.Pending, startTime: date, endTime: null }],
    [3, { id: 3, userId: 103, isDelete: false, status: EmploymentStatus.Pause, startTime: date, endTime: null }],
  ]);
  const audit: Parameters<Transaction["auditLogWriter"]["recordAuditLog"]>[0][] = [];
  const invalidations: Parameters<Parameters<typeof createSweep>[0]["recordUserDocumentChanges"]>[1][number][] = [];
  const db = Object.assign(drizzle.mock({ relations }), {
    rollback(): never {
      throw new Error("Unexpected explicit rollback");
    },
    async setTransaction() {
      throw new Error("Unexpected transaction configuration");
    },
  });
  const sweep = createSweep(
    {
      clock: { nowDate: () => now },
      logger: {
        error: () => {
          throw new Error("Unexpected transition failure");
        },
      },
      uow: createImmediateUnitOfWork({ db, observability: null }),
      async recordUserDocumentChanges(tx, changes) {
        expect(tx.db).toBe(db);
        invalidations.push(...changes);
      },
    },
    () => ({
      async lockEmployment(id) {
        return employments.get(id) ?? null;
      },
      employmentStore: {
        async updateEmploymentRecord(id, patch) {
          const current = employments.get(id);
          if (!current) return null;
          employments.set(id, { ...current, ...patch });
          return { id };
        },
      },
      assignmentStore: {
        async lockAssignmentsForEmployments() {
          return [];
        },
        async updateLockedAssignmentLifecycle() {
          throw new Error("No assignments were selected");
        },
      },
      auditLogWriter: {
        async recordAuditLog(event) {
          audit.push(event);
        },
      },
    }),
    async (_db, _date, phase, afterId = 0) =>
      (phase === "end" ? [1] : [2, 3])
        .filter((id) => id > afterId)
        .slice(0, 100)
        .map((id) => ({ id })),
  );
  return {
    execute: (signal = new AbortController().signal) => sweep.execute(date, signal),
    moveToNextDay: () => {
      now = new Date("2026-12-05T04:00:00Z");
    },
    employments,
    audit,
    invalidations,
  };
}

test("ends a due Employment before enabling eligible work and preserves an Employment paused after selection", async () => {
  const f = fixture();
  const result = await f.execute();
  expect(result).toEqual({ ended: 1, enabled: 1, failed: 0 });
  expect([...f.employments.values()].map(({ status }) => status)).toEqual([
    EmploymentStatus.Disable,
    EmploymentStatus.Enable,
    EmploymentStatus.Pause,
  ]);
  expect(f.audit.map(({ action, targetId }) => [action, targetId])).toEqual([
    ["worker.employment.end", 1],
    ["worker.employment.enable", 2],
  ]);
  expect(f.invalidations).toEqual([
    { kind: "employment", userId: 101 },
    { kind: "employment", userId: 102 },
  ]);
});

test("a stale Beijing date and an aborted sweep both leave work pending", async () => {
  const aborted = fixture();
  const stale = fixture();
  stale.moveToNextDay();
  for (const [f, result] of [
    [aborted, await aborted.execute(AbortSignal.abort())],
    [stale, await stale.execute()],
  ] as const) {
    expect(result).toEqual({ ended: 0, enabled: 0, failed: 0 });
    expect(f.audit).toEqual([]);
    expect(f.invalidations).toEqual([]);
  }
});

test("stops paging on a short page without an empty tail scan and continues paging after a full 100-row page", async () => {
  const date = "2026-12-04";
  const now = new Date("2026-12-04T04:00:00Z");
  const endIds = Array.from({ length: 101 }, (_, index) => index + 1);
  const enableIds = [201, 202];
  const employments = new Map<number, LockedEmployment>([
    ...endIds.map((id): [number, LockedEmployment] => [
      id,
      { id, userId: 1000 + id, isDelete: false, status: EmploymentStatus.Enable, startTime: null, endTime: date },
    ]),
    ...enableIds.map((id): [number, LockedEmployment] => [
      id,
      { id, userId: 1000 + id, isDelete: false, status: EmploymentStatus.Pending, startTime: date, endTime: null },
    ]),
  ]);
  const calls: Array<{ phase: "end" | "enable"; afterId: number | undefined }> = [];
  const db = Object.assign(drizzle.mock({ relations }), {
    rollback(): never {
      throw new Error("Unexpected explicit rollback");
    },
    async setTransaction() {
      throw new Error("Unexpected transaction configuration");
    },
  });
  const sweep = createSweep(
    {
      clock: { nowDate: () => now },
      logger: {
        error: () => {
          throw new Error("Unexpected transition failure");
        },
      },
      uow: createImmediateUnitOfWork({ db, observability: null }),
      async recordUserDocumentChanges() {},
    },
    () => ({
      async lockEmployment(id) {
        return employments.get(id) ?? null;
      },
      employmentStore: {
        async updateEmploymentRecord(id, patch) {
          const current = employments.get(id);
          if (!current) return null;
          employments.set(id, { ...current, ...patch });
          return { id };
        },
      },
      assignmentStore: {
        async lockAssignmentsForEmployments() {
          return [];
        },
        async updateLockedAssignmentLifecycle() {
          throw new Error("No assignments were selected");
        },
      },
      auditLogWriter: { async recordAuditLog() {} },
    }),
    async (_db, _date, phase, afterId) => {
      calls.push({ phase, afterId });
      const ids = phase === "end" ? endIds : enableIds;
      return ids
        .filter((id) => afterId === undefined || id > afterId)
        .slice(0, 100)
        .map((id) => ({ id }));
    },
  );

  const result = await sweep.execute(date, new AbortController().signal);
  expect(result).toEqual({ ended: 101, enabled: 2, failed: 0 });
  expect(calls).toEqual([
    { phase: "end", afterId: undefined },
    { phase: "end", afterId: 100 },
    { phase: "enable", afterId: undefined },
  ]);
});
