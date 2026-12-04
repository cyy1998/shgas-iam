import { describe, expect, mock, test } from "bun:test";
import { createPositionRepository } from "@admin-api/services/position/position.repository";
import { createPositionService } from "@admin-api/services/position/position.service";
import { createImmediateUnitOfWork } from "@admin-api/test/fakes";
import { EmploymentStatus, PositionStatus } from "@iam/contracts";
import { PositionCodeExistsError, PositionHasEmploymentError } from "@iam/domain/position";
import { captureRejection } from "@iam/test-support/assertions";
import { createOpenEmploymentFixtureDb } from "../../../testing/drizzle-query-capture";

function position(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    posCode: "DEV",
    posName: "Developer",
    status: PositionStatus.Enable,
    description: null,
    isDelete: false,
    createTime: new Date("2026-01-01T00:00:00Z"),
    updateTime: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

function createService(overrides: Record<string, unknown> = {}) {
  const tx = {
    auditService: { recordAuditLog: mock(async () => undefined) },
    userDocumentInvalidation: {
      recordChanges: mock(async () => undefined),
    },
    positionRepository: {
      countOpenEmploymentsByPosCode: mock(async (_posCode: string) => 0),
      lockPositionByCode: mock(async () => position()),
      setPosition: mock(async () => position()),
      softDeletePositionByCode: mock(async () => position({ isDelete: true })),
      updatePositionByCode: mock(async () => position()),
    },
  };
  const deps = {
    positionRepository: {
      getPositionDetailByCode: mock(async () => position({ memberNumber: 0 })),
      lockPositionByCode: mock(async () => position()),
    },
    uow: createImmediateUnitOfWork(tx),
    ...overrides,
  } as any;
  return { service: createPositionService(deps), tx, deps };
}

function useEmploymentFixture(
  tx: ReturnType<typeof createService>["tx"],
  fixture: { status: EmploymentStatus; isDelete: boolean },
) {
  const repository = createPositionRepository(
    createOpenEmploymentFixtureDb([
      {
        ...fixture,
        posCode: "DEV",
      },
    ]) as any,
  );
  tx.positionRepository.countOpenEmploymentsByPosCode = mock(repository.countOpenEmploymentsByPosCode);
}

describe("createPositionService", () => {
  test("updates a position inside a unit of work and records audit", async () => {
    const { service, tx } = createService();

    await expect(service.updatePosition("DEV", { posName: "Senior Developer" })).resolves.toEqual({
      changed: true,
      result: null,
    });

    expect(tx.positionRepository.updatePositionByCode).toHaveBeenCalledWith("DEV", { posName: "Senior Developer" });
    expect(tx.auditService.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "admin.position.update",
        targetCode: "DEV",
      }),
    );
    expect(tx.userDocumentInvalidation.recordChanges).toHaveBeenCalledWith([{ kind: "position", positionId: 1 }]);
  });

  test("preserves a rename conflict without recording success facts", async () => {
    const { service, tx } = createService();
    const conflict = new PositionCodeExistsError("重命名岗位编码失败：岗位编码已存在");
    tx.positionRepository.updatePositionByCode.mockRejectedValue(conflict);

    await expect(service.updatePosition("DEV", { posCode: "OPS" })).rejects.toBe(conflict);

    expect(tx.auditService.recordAuditLog).not.toHaveBeenCalled();
    expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
  });

  test.each([
    ["Enable", EmploymentStatus.Enable],
    ["Pause", EmploymentStatus.Pause],
  ])("rejects deleting a position with an Open Employment in %s state", async (_label, employmentStatus) => {
    const { service, tx } = createService();
    useEmploymentFixture(tx, { status: employmentStatus, isDelete: false });

    await expect(service.deletePosition("DEV")).rejects.toThrow();

    expect(tx.positionRepository.softDeletePositionByCode).not.toHaveBeenCalled();
  });

  test.each([
    ["Enable", EmploymentStatus.Enable, PositionStatus.Pause],
    ["Pause", EmploymentStatus.Pause, PositionStatus.Disable],
  ])(
    "rejects a status transition when the position has an Open Employment in %s state",
    async (_employmentState, employmentStatus, status) => {
      const { service, tx } = createService();
      useEmploymentFixture(tx, { status: employmentStatus, isDelete: false });

      await expect(service.updatePositionStatus("DEV", status)).rejects.toBeInstanceOf(PositionHasEmploymentError);

      expect(tx.positionRepository.updatePositionByCode).not.toHaveBeenCalled();
    },
  );

  test("re-enables a position without inspecting or changing its Employments", async () => {
    const { service, tx } = createService();
    tx.positionRepository.lockPositionByCode.mockResolvedValue(position({ status: PositionStatus.Disable }));
    tx.positionRepository.countOpenEmploymentsByPosCode.mockResolvedValue(1);

    await expect(service.updatePositionStatus("DEV", PositionStatus.Enable)).resolves.toEqual({
      changed: true,
      result: null,
    });

    expect(tx.positionRepository.countOpenEmploymentsByPosCode).not.toHaveBeenCalled();
    expect(tx.positionRepository.updatePositionByCode).toHaveBeenCalledWith("DEV", {
      status: PositionStatus.Enable,
    });
  });

  test.each([
    ["Ended Employment", EmploymentStatus.Disable, false],
    ["Legacy Employment Tombstone", EmploymentStatus.Enable, true],
  ])("allows a position status change when referenced only by %s history", async (_label, status, isDelete) => {
    const { service, tx } = createService();
    useEmploymentFixture(tx, { status, isDelete });

    await expect(service.updatePositionStatus("DEV", PositionStatus.Disable)).resolves.toEqual({
      changed: true,
      result: null,
    });

    expect(tx.positionRepository.updatePositionByCode).toHaveBeenCalledWith("DEV", {
      status: PositionStatus.Disable,
    });
    expect(tx.userDocumentInvalidation.recordChanges).toHaveBeenCalledWith([{ kind: "position", positionId: 1 }]);
  });

  test.each([
    ["Ended Employment", EmploymentStatus.Disable, false],
    ["Legacy Employment Tombstone", EmploymentStatus.Enable, true],
  ])("allows deleting a position referenced only by %s history", async (_label, status, isDelete) => {
    const { service, tx } = createService();
    useEmploymentFixture(tx, { status, isDelete });

    await expect(service.deletePosition("DEV")).resolves.toEqual({ changed: true, result: null });

    expect(tx.positionRepository.countOpenEmploymentsByPosCode).toHaveBeenCalledWith("DEV");
    expect(tx.positionRepository.softDeletePositionByCode).toHaveBeenCalledWith("DEV");
    expect(tx.userDocumentInvalidation.recordChanges).toHaveBeenCalledWith([{ kind: "position", positionId: 1 }]);
  });
});

test.each(["update", "status", "delete"] as const)(
  "rejects a zero-row Position %s without auditing success or dirtying documents",
  async (operation) => {
    const { service, tx } = createService();
    tx.positionRepository.updatePositionByCode.mockImplementationOnce(async () => null as never);
    tx.positionRepository.softDeletePositionByCode.mockImplementationOnce(async () => null as never);
    const commands = {
      update: () => service.updatePosition("DEV", { posName: "Changed" }),
      status: () => service.updatePositionStatus("DEV", PositionStatus.Disable),
      delete: () => service.deletePosition("DEV"),
    };

    const error = await captureRejection(commands[operation]());

    expect(error).toBeInstanceOf(Error);
    expect(tx.auditService.recordAuditLog).not.toHaveBeenCalled();
    expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
  },
);
