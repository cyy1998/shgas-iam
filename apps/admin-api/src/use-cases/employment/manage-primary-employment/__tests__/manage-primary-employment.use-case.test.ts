import { describe, expect, mock, test } from "bun:test";
import { createImmediateUnitOfWork } from "@admin-api/test/fakes";
import { createManagePrimaryEmploymentUseCase } from "@admin-api/use-cases/employment/manage-primary-employment/manage-primary-employment.use-case";
import { EmploymentStatus } from "@iam/contracts";
import { EmploymentNotEditableError, EmploymentNotFoundError } from "@iam/domain/employment";
import { captureRejection } from "@iam/test-support/assertions";

const now = new Date("2026-01-01T00:00:00.000Z");

function employment(overrides: Record<string, unknown> = {}) {
  return {
    id: 4,
    userId: 1,
    posId: 3,
    orgId: 2,
    isPrimary: false,
    status: EmploymentStatus.Enable,
    startTime: "2025-01-01",
    endTime: null,
    description: null,
    isDelete: false,
    createTime: now,
    updateTime: now,
    ...overrides,
  };
}

function createLifecycle() {
  const currentEmployment = employment();
  const tx = {
    auditLogWriter: { recordAuditLog: mock(async () => undefined) },
    userDocumentInvalidation: { recordChanges: mock(async () => undefined) },
    employmentStore: {
      getEmploymentLifecycleContextById: mock(async () => ({ employment: currentEmployment })),
      getOpenPrimaryEmploymentIdsByUserId: mock(async () => [9]),
      lockEmploymentsByIds: mock(async () => [currentEmployment, employment({ id: 9, isPrimary: true })]),
      updateEmploymentRecord: mock(async (id: number, patch: { isPrimary: boolean }) => ({
        ...currentEmployment,
        id,
        ...patch,
      })),
    },
  };

  return {
    tx,
    useCase: createManagePrimaryEmploymentUseCase({
      uow: createImmediateUnitOfWork(tx),
    }),
  };
}

describe("Employment Lifecycle Primary", () => {
  test("sets an enabled Employment as the only Open Primary", async () => {
    const { tx, useCase } = createLifecycle();

    expect(
      await useCase.execute({
        command: "set",
        employmentId: 4,
      }),
    ).toEqual({ changed: true, result: null });

    expect(tx.employmentStore.updateEmploymentRecord).toHaveBeenCalledWith(9, { isPrimary: false });
    expect(tx.employmentStore.updateEmploymentRecord).toHaveBeenCalledWith(4, {
      isPrimary: true,
    });
    expect(tx.auditLogWriter.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "admin.employment.set_primary",
        targetId: 4,
        details: expect.objectContaining({ changed: true, primary: true }),
      }),
    );
    expect(tx.userDocumentInvalidation.recordChanges).toHaveBeenCalledWith([{ kind: "employment", userId: 1 }]);
  });

  test("allows a paused Employment to become Primary", async () => {
    const { tx, useCase } = createLifecycle();
    tx.employmentStore.lockEmploymentsByIds.mockResolvedValueOnce([employment({ status: EmploymentStatus.Pause })]);

    expect(
      await useCase.execute({
        command: "set",
        employmentId: 4,
      }),
    ).toEqual({ changed: true, result: null });

    expect(tx.employmentStore.updateEmploymentRecord).toHaveBeenCalledWith(4, {
      isPrimary: true,
    });
  });

  test("clears the current Primary and permits zero Open Primary Employments", async () => {
    const { tx, useCase } = createLifecycle();
    tx.employmentStore.lockEmploymentsByIds.mockResolvedValueOnce([employment({ isPrimary: true })]);

    expect(
      await useCase.execute({
        command: "clear",
        employmentId: 4,
      }),
    ).toEqual({ changed: true, result: null });

    expect(tx.employmentStore.updateEmploymentRecord).toHaveBeenCalledWith(4, {
      isPrimary: false,
    });
    expect(tx.auditLogWriter.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "admin.employment.clear_primary",
        details: expect.objectContaining({ changed: true, primary: false }),
      }),
    );
  });

  test.each([
    ["set" as const, true],
    ["clear" as const, false],
  ])("treats an already satisfied %s command as an idempotent success", async (command, isPrimary) => {
    const { tx, useCase } = createLifecycle();
    tx.employmentStore.lockEmploymentsByIds.mockResolvedValueOnce([employment({ isPrimary })]);

    expect(await useCase.execute({ command, employmentId: 4 })).toEqual({ changed: false, result: null });

    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
    expect(tx.auditLogWriter.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({ changed: false }),
      }),
    );
    expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
  });

  test.each(["set" as const, "clear" as const])("rejects %s for an Ended Employment", async (command) => {
    const { tx, useCase } = createLifecycle();
    tx.employmentStore.lockEmploymentsByIds.mockResolvedValueOnce([
      employment({
        status: EmploymentStatus.Disable,
        endTime: "2026-01-01",
      }),
    ]);

    expect(await captureRejection(useCase.execute({ command, employmentId: 4 }))).toBeInstanceOf(
      EmploymentNotEditableError,
    );

    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
    expect(tx.auditLogWriter.recordAuditLog).not.toHaveBeenCalled();
    expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
  });

  test("rejects a Legacy Employment Tombstone without rewriting its Primary field", async () => {
    const { tx, useCase } = createLifecycle();
    (tx.employmentStore.getEmploymentLifecycleContextById as any).mockResolvedValueOnce(null);

    expect(
      await captureRejection(
        useCase.execute({
          command: "set",
          employmentId: 4,
        }),
      ),
    ).toBeInstanceOf(EmploymentNotFoundError);

    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
  });

  test("leaves a selected Primary candidate unchanged when it ended before protection", async () => {
    const { tx, useCase } = createLifecycle();
    tx.employmentStore.lockEmploymentsByIds.mockResolvedValueOnce([
      employment(),
      employment({ id: 9, isPrimary: true, status: EmploymentStatus.Disable, endTime: "2026-01-01" }),
    ]);

    const result = await useCase.execute({ command: "set", employmentId: 4 });

    expect(result).toEqual({ changed: true, result: null });
    expect(tx.employmentStore.updateEmploymentRecord).toHaveBeenCalledTimes(1);
  });

  test("rejects a target that disappeared after selection", async () => {
    const { tx, useCase } = createLifecycle();
    tx.employmentStore.lockEmploymentsByIds.mockResolvedValueOnce([]);
    let failure: unknown;
    try {
      await useCase.execute({ command: "set", employmentId: 4 });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(EmploymentNotFoundError);
    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
    expect(tx.auditLogWriter.recordAuditLog).not.toHaveBeenCalled();
    expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
  });

  test.each([4, 9])("rejects a zero-row update for protected Employment %s without success effects", async (id) => {
    const { tx, useCase } = createLifecycle();
    tx.employmentStore.updateEmploymentRecord.mockImplementation(async (targetId, patch) => {
      if (targetId === id) return undefined as any;
      return employment({ id: targetId, ...patch });
    });
    let failure: unknown;
    try {
      await useCase.execute({ command: "set", employmentId: 4 });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(Error);
    expect(tx.auditLogWriter.recordAuditLog).not.toHaveBeenCalled();
    expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
  });
});
