import { expect, mock, test } from "bun:test";
import { OrganizationResponsibilityAssignmentStatus as AssignmentStatus, EmploymentStatus } from "@iam/contracts-core";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import { createEmploymentLifecycle, type EmploymentAssignmentStore } from "../employment-lifecycle";

const employment = {
  id: 5,
  userId: 7,
  isDelete: false,
  status: EmploymentStatus.Enable,
  startTime: "2026-01-01",
  endTime: null,
};
const beforeMidnight = new Date("2026-01-02T15:59:59Z");
const midnight = new Date("2026-01-02T16:00:00Z");
const assignment = {
  id: 9,
  employmentId: employment.id,
  targetOrganizationId: 11,
  typeCode: "head",
  status: AssignmentStatus.Enable,
  startTime: new Date("2026-01-01T00:00:00Z"),
  endTime: new Date("2026-01-31T16:00:00Z"),
};

function fixture(
  origin: Parameters<typeof createEmploymentLifecycle>[1],
  { afterLock = beforeMidnight, now = beforeMidnight } = {},
) {
  const lockAssignmentsForEmployments = mock<EmploymentAssignmentStore["lockAssignmentsForEmployments"]>(async () => {
    now = afterLock;
    return [assignment];
  });
  const updateLockedAssignmentLifecycle = mock<EmploymentAssignmentStore["updateLockedAssignmentLifecycle"]>(
    async ({ assignment, status, endTime }) => ({
      ...assignment,
      beforeStatus: assignment.status,
      beforeEndTime: assignment.endTime,
      afterStatus: status,
      afterEndTime: endTime,
    }),
  );
  const updateEmploymentRecord = mock<
    Parameters<typeof createEmploymentLifecycle>[0]["employmentStore"]["updateEmploymentRecord"]
  >(async (id) => ({ id }));
  const recordAuditLog = mock(async (_audit: AuditLogInput) => {});
  const lifecycle = createEmploymentLifecycle(
    {
      employmentStore: { updateEmploymentRecord },
      assignmentStore: { lockAssignmentsForEmployments, updateLockedAssignmentLifecycle },
      auditLogWriter: { recordAuditLog },
      clock: { nowDate: () => now },
    },
    origin,
  );
  return {
    lifecycle,
    lockAssignmentsForEmployments,
    updateEmploymentRecord,
    updateLockedAssignmentLifecycle,
    recordAuditLog,
    setTime: (time: Date) => {
      now = time;
    },
  };
}

test("moving an enabled Employment to Pending pauses its enabled Assignments and preserves their cutoff", async () => {
  const f = fixture({ kind: "admin" });
  const result = await f.lifecycle.changeForDate(employment, {
    action: "editPeriod",
    period: { startTime: "2026-01-03", endTime: null },
  });

  expect(f.lockAssignmentsForEmployments).toHaveBeenCalledWith({ employmentIds: [5], command: "end" });
  expect(f.updateEmploymentRecord).toHaveBeenCalledWith(5, {
    status: EmploymentStatus.Pending,
    startTime: "2026-01-03",
  });
  expect(f.updateLockedAssignmentLifecycle).toHaveBeenCalledWith({
    assignment,
    status: AssignmentStatus.Pause,
    endTime: assignment.endTime,
  });
  expect(result.documentChanges).toEqual([
    { kind: "employment", userId: 7 },
    { kind: "organization-responsibility-assignment", userId: 7 },
  ]);
  expect(f.recordAuditLog.mock.calls[0]?.[0]).toMatchObject({
    action: "admin.organization_responsibility_assignment.pause",
    eventTime: beforeMidnight,
    details: { cause: { kind: "employment", action: "editPeriod", employmentId: 5 } },
  });
});

test("a period edit uses the Beijing date after locking Assignments to distinguish activation from expiration", async () => {
  const f = fixture({ kind: "admin" }, { afterLock: midnight });
  const result = await f.lifecycle.changeForDate(employment, {
    action: "editPeriod",
    period: { startTime: "2026-01-03", endTime: "2026-01-04" },
    description: "edited",
  });
  expect(result.change.toStatus).toBe(EmploymentStatus.Enable);
  expect(f.updateLockedAssignmentLifecycle).not.toHaveBeenCalled();

  const expired = fixture({ kind: "admin" }, { afterLock: new Date("2026-01-03T16:00:00Z") });
  const ended = await expired.lifecycle.changeForDate(employment, {
    action: "editPeriod",
    period: { startTime: "2026-01-03", endTime: "2026-01-04" },
    description: "edited",
  });
  expect(expired.updateEmploymentRecord).toHaveBeenCalledWith(5, {
    status: EmploymentStatus.Disable,
    isPrimary: false,
    startTime: "2026-01-03",
    endTime: "2026-01-04",
    description: "edited",
  });
  expect(expired.updateLockedAssignmentLifecycle).toHaveBeenCalledWith({
    assignment,
    status: AssignmentStatus.Disable,
    endTime: ended.observedAt,
  });
  expect(expired.recordAuditLog.mock.calls[0]?.[0]).toMatchObject({
    action: "admin.organization_responsibility_assignment.end",
    eventTime: ended.observedAt,
  });
});

test("a sweep skips a stale Beijing date both before and after waiting for Assignments", async () => {
  const dueEmployment = { ...employment, endTime: "2026-01-02" };
  const stale = fixture({ kind: "worker" }, { now: midnight });
  expect(await stale.lifecycle.sweep(dueEmployment, "2026-01-02", "end")).toBeUndefined();
  expect(stale.lockAssignmentsForEmployments).not.toHaveBeenCalled();

  const crossed = fixture({ kind: "worker" }, { afterLock: midnight });
  expect(await crossed.lifecycle.sweep(dueEmployment, "2026-01-02", "end")).toBeUndefined();
  expect(crossed.lockAssignmentsForEmployments).toHaveBeenCalledTimes(1);
  expect(crossed.updateEmploymentRecord).not.toHaveBeenCalled();
  expect(crossed.updateLockedAssignmentLifecycle).not.toHaveBeenCalled();
  expect(crossed.recordAuditLog).not.toHaveBeenCalled();
});

test("the Worker records scheduled Assignment end with the same change details and instant as the cascade", async () => {
  const f = fixture({ kind: "worker" });
  const result = await f.lifecycle.sweep({ ...employment, endTime: "2026-01-02" }, "2026-01-02", "end");
  expect(result?.outcome).toBe("ended");
  expect(f.recordAuditLog.mock.calls[0]?.[0]).toEqual({
    action: "admin.organization_responsibility_assignment.end",
    targetType: "organization_responsibility_assignment",
    targetId: assignment.id,
    eventTime: beforeMidnight,
    actorType: "system",
    actorSystemKey: "employment-lifecycle",
    outcome: "success",
    details: {
      binding: { employmentId: 5, targetOrganizationId: 11, typeCode: "head" },
      changed: true,
      before: { status: assignment.status, startTime: assignment.startTime, endTime: assignment.endTime },
      after: { status: AssignmentStatus.Disable, startTime: assignment.startTime, endTime: beforeMidnight },
      cause: { kind: "employment", action: "end", employmentId: 5 },
      trigger: "schedule",
    },
  });
});

test("resignation rechecks scope after locking Assignments and reads the end instant after that recheck", async () => {
  const f = fixture({ kind: "admin" });
  const result = await f.lifecycle.resign({
    userId: employment.userId,
    employments: [employment],
    async recheckScope() {
      expect(f.lockAssignmentsForEmployments).toHaveBeenCalledWith({ employmentIds: [5], command: "end" });
      expect(f.updateEmploymentRecord).not.toHaveBeenCalled();
      f.setTime(midnight);
    },
  });
  expect(result.transactionTime).toBe(midnight);
  expect(result.endedEmployments[0]?.finalPeriod.endTime).toBe("2026-01-03");
  expect(f.recordAuditLog.mock.calls[0]?.[0]).toMatchObject({
    action: "admin.organization_responsibility_assignment.end",
    eventTime: midnight,
    details: { cause: { kind: "user", action: "resignation", userId: 7 } },
  });
});

test("confirmed deletion closes pending tenures and incoming appointments without ending their external holders", async () => {
  const f = fixture({ kind: "admin" });
  const cause = { kind: "organization", id: 11, action: "delete", batchId: "batch" } as const;
  const pending = { ...employment, status: EmploymentStatus.Pending, startTime: "2026-01-10" };
  const incoming = { ...assignment, employmentId: 42, status: AssignmentStatus.Pause, endTime: null };
  const result = await f.lifecycle.endForDeletion({ employments: [pending], assignments: [incoming], cause });
  expect(f.updateEmploymentRecord.mock.calls).toEqual([
    [5, { status: EmploymentStatus.Disable, isPrimary: false, startTime: null, endTime: "2026-01-02" }],
  ]);
  expect(result.endedEmployments).toMatchObject([
    { change: { employmentId: 5, previousPeriod: { startTime: "2026-01-10" } } },
  ]);
  expect(f.updateLockedAssignmentLifecycle).toHaveBeenCalledWith({
    assignment: incoming,
    status: AssignmentStatus.Disable,
    endTime: beforeMidnight,
  });
  expect(f.recordAuditLog.mock.calls[0]?.[0]).toMatchObject({
    targetId: 9,
    details: { cause, binding: { employmentId: 42 } },
  });
});
