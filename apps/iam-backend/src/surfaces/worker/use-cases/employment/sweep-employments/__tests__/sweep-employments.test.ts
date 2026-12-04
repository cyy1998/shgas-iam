import { expect, test } from "bun:test";
import { createImmediateUnitOfWork } from "@backend/platform/unit-of-work/testing";
import { EmploymentStatus } from "@iam/contracts-core";
import type { SweepEmploymentsUseCaseDeps } from "../sweep-employments.port";
import { createSweepEmploymentsUseCase } from "../sweep-employments.use-case";

type Transaction = Parameters<Parameters<SweepEmploymentsUseCaseDeps["uow"]["transaction"]>[0]>[0];
type LockedEmployment = NonNullable<Awaited<ReturnType<Transaction["lockEmployment"]>>>;

function fixture() {
  const date = "2026-12-04";
  let now = new Date("2026-12-04T04:00:00Z");
  const employments = new Map<number, LockedEmployment>([
    [1, { id: 1, userId: 101, isDelete: false, status: EmploymentStatus.Enable, startTime: null, endTime: date }],
    [2, { id: 2, userId: 102, isDelete: false, status: EmploymentStatus.Pending, startTime: date, endTime: null }],
    [3, { id: 3, userId: 103, isDelete: false, status: EmploymentStatus.Pause, startTime: date, endTime: null }],
  ]);
  const audit: Parameters<Transaction["recordAudit"]>[0][] = [];
  const invalidations: Parameters<Transaction["invalidateDocuments"]>[0][number][] = [];
  const sweep = createSweepEmploymentsUseCase({
    clock: { nowDate: () => now },
    reportTransitionFailure: (_candidate, error) => {
      throw error;
    },
    uow: createImmediateUnitOfWork<Omit<Transaction, "afterCommit">>({
      async selectCandidates(_date, phase, afterId = 0) {
        const id = (phase === "end" ? [1] : [2, 3]).find((id) => id > afterId);
        return id === undefined ? [] : [{ id }];
      },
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
      assignments: {
        async lockAssignmentsForEmployment() {
          return [];
        },
        async updateLockedAssignmentLifecycle() {
          throw new Error("No assignments were selected");
        },
      },
      async recordAudit(event) {
        audit.push(event);
      },
      async invalidateDocuments(changes) {
        invalidations.push(...changes);
      },
    }),
  });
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
