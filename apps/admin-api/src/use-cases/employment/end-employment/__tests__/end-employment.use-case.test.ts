import { describe, expect, mock, test } from "bun:test";
import { createFakeClock, createImmediateUnitOfWork } from "@admin-api/test/fakes";
import { createEndEmploymentUseCase } from "@admin-api/use-cases/employment/end-employment/end-employment.use-case";
import { EmploymentStatus } from "@iam/contracts";

const startTime = new Date("2025-01-01T00:00:00.000Z");
const transactionTime = new Date("2026-01-01T00:00:00.000Z");

function employment(overrides: Record<string, unknown> = {}) {
  return {
    id: 4,
    userId: 1,
    posId: 3,
    orgId: 2,
    isPrimary: true,
    status: EmploymentStatus.Enable,
    startTime: "2025-01-01",
    endTime: null,
    description: null,
    isDelete: false,
    createTime: startTime,
    updateTime: transactionTime,
    ...overrides,
  };
}

function createLifecycle() {
  const currentEmployment = employment();
  const tx = {
    auditLogWriter: { recordAuditLog: mock(async () => undefined) },
    responsibilityParentLifecycle: {
      lockAssignmentsForEmployment: mock(async () => []),
      endOpenAssignmentsForEmployment: mock(async () => true),
    },
    userDocumentInvalidation: { recordChanges: mock(async () => undefined) },
    employmentStore: {
      lockEmploymentLifecycleContextById: mock(async () => ({ employment: currentEmployment })),
      updateEmploymentRecord: mock(async (_id: number, patch: Record<string, unknown>) => ({
        ...currentEmployment,
        ...patch,
      })),
    },
  };

  return {
    tx,
    useCase: createEndEmploymentUseCase({
      clock: createFakeClock(transactionTime.getTime()),
      uow: createImmediateUnitOfWork(tx),
    }),
  };
}

describe("Employment Lifecycle End", () => {
  test("ends an enabled Employment at one transaction time and clears Primary", async () => {
    const { tx, useCase } = createLifecycle();

    expect(await useCase.execute({ employmentId: 4 })).toEqual({ changed: true, result: null });

    expect(tx.employmentStore.updateEmploymentRecord).toHaveBeenCalledWith(4, {
      status: EmploymentStatus.Disable,
      startTime: "2025-01-01",
      endTime: "2026-01-01",
      isPrimary: false,
    });
    expect(tx.auditLogWriter.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "admin.employment.end",
        targetId: 4,
        details: expect.objectContaining({
          endTime: "2026-01-01",
          fromStatus: EmploymentStatus.Enable,
          toStatus: EmploymentStatus.Disable,
        }),
      }),
    );
    expect(tx.responsibilityParentLifecycle.endOpenAssignmentsForEmployment).toHaveBeenCalledWith({
      action: "end",
      auditContext: undefined,
      selectedAssignments: [],
      employmentId: 4,
      endTime: transactionTime,
    });
    expect(tx.userDocumentInvalidation.recordChanges).toHaveBeenCalledWith([
      { kind: "employment", userId: 1 },
      { kind: "organization-responsibility-assignment", userId: 1 },
    ]);
  });

  test("ends a paused Employment without rewriting its start time", async () => {
    const { tx, useCase } = createLifecycle();
    tx.employmentStore.lockEmploymentLifecycleContextById.mockResolvedValueOnce({
      employment: employment({ status: EmploymentStatus.Pause }),
    });

    expect(await useCase.execute({ employmentId: 4 })).toEqual({ changed: true, result: null });

    expect(tx.employmentStore.updateEmploymentRecord).toHaveBeenCalledWith(4, {
      status: EmploymentStatus.Disable,
      startTime: "2025-01-01",
      endTime: "2026-01-01",
      isPrimary: false,
    });
  });

  test("treats an already ended Employment as an idempotent success", async () => {
    const { tx, useCase } = createLifecycle();
    const originalEndTime = "2025-12-01";
    tx.employmentStore.lockEmploymentLifecycleContextById.mockResolvedValueOnce({
      employment: employment({
        status: EmploymentStatus.Disable,
        endTime: originalEndTime,
        isPrimary: false,
      }),
    });

    expect(await useCase.execute({ employmentId: 4 })).toEqual({ changed: false, result: null });

    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
    expect(tx.responsibilityParentLifecycle.endOpenAssignmentsForEmployment).not.toHaveBeenCalled();
    expect(tx.auditLogWriter.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({ changed: false }),
      }),
    );
    expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
  });
});
