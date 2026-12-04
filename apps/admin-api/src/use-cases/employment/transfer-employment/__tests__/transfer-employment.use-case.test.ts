import { describe, expect, mock, test } from "bun:test";
import type { AdminEmploymentRecordCreate } from "@admin-api/services/employment/employment.type";
import { createFakeClock, createImmediateUnitOfWork } from "@admin-api/test/fakes";
import { createTransferEmploymentUseCase } from "@admin-api/use-cases/employment/transfer-employment/transfer-employment.use-case";
import {
  EmploymentStatus,
  OrganizationLevel,
  OrganizationStatus,
  OrganizationType,
  PositionStatus,
  UserStatus,
  UserType,
} from "@iam/contracts";
import {
  EmploymentAlreadyExistsError,
  EmploymentNotEditableError,
  EmploymentNotFoundError,
  EmploymentOrganizationScopeMismatchError,
} from "@iam/domain/employment";
import { OrganizationNotFoundError } from "@iam/domain/organization";
import { PositionNotFoundError } from "@iam/domain/position";
import { UserNotFoundError } from "@iam/domain/user";
import { captureRejection } from "@iam/test-support/assertions";
import { createTestHrEmploymentAuthorization } from "../../../../testing/hr-employment-authorization";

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
  const source = employment();
  const user = {
    id: 1,
    subjectIdentifier: "00000000-0000-4000-8000-000000000001",
    username: "zhangsan",
    wxId: null,
    name: "张三",
    password: null,
    mobile: "13800000000",
    userType: UserType.Formal,
    orderNum: 0,
    status: UserStatus.Enable,
    isDelete: false,
    createTime: startTime,
    updateTime: transactionTime,
  };
  const organization = {
    id: 20,
    orgCode: "TARGET_ORG",
    orgName: "Target Organization",
    parentId: -1,
    businessParentId: -1,
    path: "/TARGET_ORG",
    level: OrganizationLevel.Two,
    orgType: OrganizationType.Department,
    orderNum: 0,
    isVirtual: false,
    isEntity: true,
    status: OrganizationStatus.Enable,
    isDelete: false,
    createTime: startTime,
    updateTime: transactionTime,
  };
  const position = {
    id: 30,
    posCode: "TARGET_POS",
    posName: "Target Position",
    status: PositionStatus.Enable,
    description: null,
    isDelete: false,
    createTime: startTime,
    updateTime: transactionTime,
  };
  const sourceOrganization = {
    ...organization,
    id: 2,
    orgCode: "SOURCE_ORG",
    orgName: "Source Organization",
  };
  const sourcePosition = {
    ...position,
    id: 3,
    posCode: "SOURCE_POS",
    posName: "Source Position",
  };
  const tx = {
    auditLogWriter: { recordAuditLog: mock(async () => undefined) },
    responsibilityParentLifecycle: {
      lockAssignmentsForEmployment: mock(async () => []),
      endOpenAssignmentsForEmployment: mock(async () => true),
    },
    userDocumentInvalidation: { recordChanges: mock(async () => undefined) },
    employmentStore: {
      createEmploymentRecord: mock(async (input: AdminEmploymentRecordCreate) => ({
        id: 10,
        ...input,
        createTime: transactionTime,
        updateTime: transactionTime,
        isDelete: false,
      })),
      getEmploymentLifecycleContextById: mock(async () => ({
        employment: source,
        organization: sourceOrganization,
        position: sourcePosition,
      })),
      getOpenEmploymentByUserOrgPosId: mock(async () => null),
      getOpenPrimaryEmploymentIdsByUserId: mock(async () => [9]),
      lockEmploymentsByIds: mock(async () => [source, employment({ id: 9 })]),
      updateEmploymentRecord: mock(async (id: number, patch: Record<string, unknown>) => ({
        ...source,
        id,
        ...patch,
      })),
    },
    organizationReader: {
      getOrganizationByCode: mock(async () => organization),
      isOrganizationDescendantOf: mock(async () => true),
    },
    positionReader: { getPositionByCode: mock(async () => position) },
    userReader: { getUserByIdForAdmin: mock(async () => user) },
  };
  const clock = createFakeClock(transactionTime.getTime());

  return {
    clock,
    tx,
    useCase: createTransferEmploymentUseCase({
      clock,
      uow: createImmediateUnitOfWork(tx),
    }),
  };
}

describe("Employment Lifecycle Transfer", () => {
  test("ends the source and creates an enabled non-primary Employment at one transaction time", async () => {
    const { clock, tx, useCase } = createLifecycle();

    expect(
      await useCase.execute({
        employmentId: 4,
        newOrgCode: "TARGET_ORG",
        newPosCode: "TARGET_POS",
        isPrimary: false,
        description: "transferred",
      }),
    ).toEqual({ changed: true, result: { id: 10 } });

    expect(clock.nowDate).toHaveBeenCalledTimes(1);
    expect(tx.employmentStore.updateEmploymentRecord).toHaveBeenCalledWith(4, {
      status: EmploymentStatus.Disable,
      startTime: "2025-01-01",
      endTime: "2026-01-01",
      isPrimary: false,
    });
    expect(tx.employmentStore.createEmploymentRecord).toHaveBeenCalledWith({
      userId: 1,
      orgId: 20,
      posId: 30,
      isPrimary: false,
      startTime: "2026-01-01",
      endTime: null,
      description: "transferred",
      status: EmploymentStatus.Enable,
    });
    expect(tx.employmentStore.updateEmploymentRecord).toHaveBeenCalledTimes(1);
    expect(tx.auditLogWriter.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "admin.employment.transfer",
        targetId: 4,
        details: expect.objectContaining({
          changed: true,
          newEmploymentId: 10,
          endTime: "2026-01-01",
          startTime: "2026-01-01",
          newIsPrimary: false,
          username: "zhangsan",
          orgCode: "SOURCE_ORG",
          posCode: "SOURCE_POS",
        }),
      }),
    );
    expect(tx.responsibilityParentLifecycle.endOpenAssignmentsForEmployment).toHaveBeenCalledWith({
      action: "transfer",
      auditContext: undefined,
      employmentId: 4,
      endTime: transactionTime,
      selectedAssignments: [],
    });
    expect(tx.userDocumentInvalidation.recordChanges).toHaveBeenCalledWith([
      { kind: "employment", userId: 1 },
      { kind: "organization-responsibility-assignment", userId: 1 },
    ]);
  });

  test("transfers a paused source into an enabled Primary without inheriting its lifecycle state", async () => {
    const { tx, useCase } = createLifecycle();
    tx.employmentStore.lockEmploymentsByIds.mockResolvedValueOnce([
      employment({
        status: EmploymentStatus.Pause,
        isPrimary: false,
      }),
      employment({ id: 9 }),
    ]);

    expect(
      await useCase.execute({
        employmentId: 4,
        newOrgCode: "TARGET_ORG",
        newPosCode: "TARGET_POS",
        isPrimary: true,
      }),
    ).toEqual({ changed: true, result: { id: 10 } });

    expect(tx.employmentStore.updateEmploymentRecord).toHaveBeenCalledWith(9, { isPrimary: false });
    expect(tx.employmentStore.createEmploymentRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        isPrimary: true,
        status: EmploymentStatus.Enable,
        endTime: null,
      }),
    );
  });

  test("rejects an Ended Employment before writing either side of the transfer", async () => {
    const { tx, useCase } = createLifecycle();
    tx.employmentStore.lockEmploymentsByIds.mockResolvedValueOnce([
      employment({
        status: EmploymentStatus.Disable,
        endTime: "2026-01-01",
        isPrimary: false,
      }),
      employment({ id: 9 }),
    ]);

    expect(
      await captureRejection(
        useCase.execute({
          employmentId: 4,
          newOrgCode: "TARGET_ORG",
          newPosCode: "TARGET_POS",
          isPrimary: false,
        }),
      ),
    ).toBeInstanceOf(EmploymentNotEditableError);

    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
    expect(tx.employmentStore.createEmploymentRecord).not.toHaveBeenCalled();
    expect(tx.responsibilityParentLifecycle.endOpenAssignmentsForEmployment).not.toHaveBeenCalled();
  });

  test("rejects a disabled target Organization before ending the source", async () => {
    const { tx, useCase } = createLifecycle();
    const target = await tx.organizationReader.getOrganizationByCode();
    tx.organizationReader.getOrganizationByCode.mockResolvedValueOnce({
      ...target!,
      status: OrganizationStatus.Disable,
    });

    expect(
      await captureRejection(
        useCase.execute({
          employmentId: 4,
          newOrgCode: "TARGET_ORG",
          newPosCode: "TARGET_POS",
          isPrimary: false,
        }),
      ),
    ).toBeInstanceOf(OrganizationNotFoundError);

    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
  });

  test("rejects a soft-deleted target Organization before ending the source", async () => {
    const { tx, useCase } = createLifecycle();
    const target = await tx.organizationReader.getOrganizationByCode();
    tx.organizationReader.getOrganizationByCode.mockResolvedValueOnce({
      ...target!,
      isDelete: true,
    });

    expect(
      await captureRejection(
        useCase.execute({
          employmentId: 4,
          newOrgCode: "TARGET_ORG",
          newPosCode: "TARGET_POS",
          isPrimary: false,
        }),
      ),
    ).toBeInstanceOf(OrganizationNotFoundError);

    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
  });

  test("rejects a disabled target Position before ending the source", async () => {
    const { tx, useCase } = createLifecycle();
    const target = await tx.positionReader.getPositionByCode();
    tx.positionReader.getPositionByCode.mockResolvedValueOnce({
      ...target!,
      status: PositionStatus.Disable,
    });

    expect(
      await captureRejection(
        useCase.execute({
          employmentId: 4,
          newOrgCode: "TARGET_ORG",
          newPosCode: "TARGET_POS",
          isPrimary: false,
        }),
      ),
    ).toBeInstanceOf(PositionNotFoundError);

    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
  });

  test("rejects a soft-deleted target Position before ending the source", async () => {
    const { tx, useCase } = createLifecycle();
    const target = await tx.positionReader.getPositionByCode();
    tx.positionReader.getPositionByCode.mockResolvedValueOnce({
      ...target!,
      isDelete: true,
    });

    expect(
      await captureRejection(
        useCase.execute({
          employmentId: 4,
          newOrgCode: "TARGET_ORG",
          newPosCode: "TARGET_POS",
          isPrimary: false,
        }),
      ),
    ).toBeInstanceOf(PositionNotFoundError);

    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
  });

  test("rejects a missing source User reference before ending the source", async () => {
    const { tx, useCase } = createLifecycle();
    (tx.userReader.getUserByIdForAdmin as any).mockResolvedValueOnce(null);

    expect(
      await captureRejection(
        useCase.execute({
          employmentId: 4,
          newOrgCode: "TARGET_ORG",
          newPosCode: "TARGET_POS",
          isPrimary: false,
        }),
      ),
    ).toBeInstanceOf(UserNotFoundError);

    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
  });

  test("rejects a target Organization outside the administrator-provided scope", async () => {
    const { tx, useCase } = createLifecycle();
    tx.organizationReader.isOrganizationDescendantOf.mockResolvedValueOnce(false);

    expect(
      await captureRejection(
        useCase.execute({
          employmentId: 4,
          newOrgCode: "TARGET_ORG",
          expectedAncestorOrgCode: "COMPANY",
          newPosCode: "TARGET_POS",
          isPrimary: false,
        }),
      ),
    ).toBeInstanceOf(EmploymentOrganizationScopeMismatchError);

    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
  });

  test.each([
    ["enabled", {}],
    ["disabled", { status: OrganizationStatus.Disable }],
    ["soft-deleted", { isDelete: true }],
  ])("conceals an out-of-scope %s destination before integrity checks or writes", async (_state, overrides) => {
    const { tx, useCase } = createLifecycle();
    const target = await tx.organizationReader.getOrganizationByCode();
    tx.organizationReader.getOrganizationByCode.mockResolvedValueOnce({
      ...target!,
      ...overrides,
    });
    const denyMutation = mock((input: unknown): never => {
      throw new Error(`denied:${JSON.stringify(input)}`);
    });
    const authorization = await createTestHrEmploymentAuthorization({
      organizationIds: [2],
      denyMutation,
    });

    let failure: unknown;
    try {
      await useCase.execute(
        {
          employmentId: 4,
          newOrgCode: "TARGET_ORG",
          expectedAncestorOrgCode: "TARGET_ORG",
          newPosCode: "TARGET_POS",
          isPrimary: false,
        },
        { authorization },
      );
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeDefined();
    expect(denyMutation).toHaveBeenCalledWith({
      operationId: "admin.employment.transfer",
      resourceIdentifier: "TARGET_ORG",
      reason: "RESOURCE_OUT_OF_SCOPE",
      concealExistence: true,
    });
    expect(tx.organizationReader.isOrganizationDescendantOf).not.toHaveBeenCalled();
    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
    expect(tx.responsibilityParentLifecycle.endOpenAssignmentsForEmployment).not.toHaveBeenCalled();
    expect(tx.auditLogWriter.recordAuditLog).not.toHaveBeenCalled();
  });

  test("rejects a duplicate Open target combination before ending the source", async () => {
    const { tx, useCase } = createLifecycle();
    tx.employmentStore.getOpenEmploymentByUserOrgPosId.mockResolvedValueOnce(
      employment({
        id: 9,
        orgId: 20,
        posId: 30,
        status: EmploymentStatus.Pause,
      }) as any,
    );

    expect(
      await captureRejection(
        useCase.execute({
          employmentId: 4,
          newOrgCode: "TARGET_ORG",
          newPosCode: "TARGET_POS",
          isPrimary: false,
        }),
      ),
    ).toBeInstanceOf(EmploymentAlreadyExistsError);

    expect(tx.employmentStore.getOpenEmploymentByUserOrgPosId).toHaveBeenCalledWith(1, 20, 30, 4);
    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
  });

  test("rejects a Legacy Employment Tombstone without rewriting it", async () => {
    const { tx, useCase } = createLifecycle();
    (tx.employmentStore.getEmploymentLifecycleContextById as any).mockResolvedValueOnce(null);

    expect(
      await captureRejection(
        useCase.execute({
          employmentId: 404,
          newOrgCode: "TARGET_ORG",
          newPosCode: "TARGET_POS",
          isPrimary: false,
        }),
      ),
    ).toBeInstanceOf(EmploymentNotFoundError);

    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
    expect(tx.employmentStore.createEmploymentRecord).not.toHaveBeenCalled();
    expect(tx.auditLogWriter.recordAuditLog).not.toHaveBeenCalled();
    expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
  });

  test("leaves a selected Primary candidate unchanged when it ended before protection", async () => {
    const { tx, useCase } = createLifecycle();
    tx.employmentStore.lockEmploymentsByIds.mockResolvedValueOnce([
      employment(),
      employment({ id: 9, isPrimary: true, status: EmploymentStatus.Disable, endTime: "2026-01-01" }),
    ]);

    const result = await useCase.execute({
      employmentId: 4,
      newOrgCode: "TARGET_ORG",
      newPosCode: "TARGET_POS",
      isPrimary: true,
    });

    expect(result).toEqual({ changed: true, result: { id: 10 } });
    expect(tx.employmentStore.updateEmploymentRecord).toHaveBeenCalledTimes(1);
  });

  test("rejects a target that disappeared after selection", async () => {
    const { tx, useCase } = createLifecycle();
    tx.employmentStore.lockEmploymentsByIds.mockResolvedValueOnce([]);
    let failure: unknown;
    try {
      await useCase.execute({ employmentId: 4, newOrgCode: "TARGET_ORG", newPosCode: "TARGET_POS", isPrimary: true });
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
      await useCase.execute({ employmentId: 4, newOrgCode: "TARGET_ORG", newPosCode: "TARGET_POS", isPrimary: true });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(Error);
    expect(tx.auditLogWriter.recordAuditLog).not.toHaveBeenCalled();
    expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
  });
});
