import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { AdminOrganizationResponsibilityAuthorization } from "@admin-api/services/admin-authorization/admin-organization-responsibility-authorization.type";
import { createFakeClock, createImmediateUnitOfWork } from "@admin-api/test/fakes";
import type { OrganizationResponsibilityAssignmentLifecycleContext } from "@admin-api/use-cases/organization-responsibility/manage-assignment-lifecycle/manage-assignment-lifecycle.use-case";
import { createManageOrganizationResponsibilityAssignmentLifecycleUseCase } from "@admin-api/use-cases/organization-responsibility/manage-assignment-lifecycle/manage-assignment-lifecycle.use-case";
import {
  EmploymentStatus,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationResponsibilityTypeCode,
  OrganizationStatus,
} from "@iam/contracts";
import {
  OrganizationResponsibilityAssignmentCardinalityConflictError,
  OrganizationResponsibilityAssignmentNotFoundError,
  OrganizationResponsibilityAssignmentUnmanageableConflictError,
  OrganizationResponsibilityHolderEmploymentUnavailableError,
  OrganizationResponsibilityTargetOrganizationUnavailableError,
} from "@iam/domain/organization-responsibility";
import { captureRejection } from "@iam/test-support/assertions";
import {
  testFullOrganizationResponsibilityAuthorization,
  withTestFullOrganizationResponsibilityAuthorization,
} from "../../../../testing/admin-authorization";

const now = new Date("2026-08-20T08:00:00.000Z");
const assignmentStartTime = new Date("2026-08-20T00:00:00.000Z");

function createLifecycle(
  status: OrganizationResponsibilityAssignmentStatus = OrganizationResponsibilityAssignmentStatus.Enable,
) {
  const clock = createFakeClock(now.getTime());
  const context: OrganizationResponsibilityAssignmentLifecycleContext = {
    assignment: {
      id: 31,
      employmentId: 11,
      targetOrganizationId: 22,
      typeCode: OrganizationResponsibilityTypeCode.Head,
      status,
      startTime: assignmentStartTime,
      endTime:
        status === OrganizationResponsibilityAssignmentStatus.Disable ? new Date("2026-08-20T06:00:00.000Z") : null,
    },
    employment: {
      userId: 7,
      organizationId: 21,
      status: EmploymentStatus.Enable,
      isDelete: false,
    },
    targetOrganization: {
      status: OrganizationStatus.Enable,
      isDelete: false,
    },
  };
  const tx = {
    assignmentStore: {
      isEndpointPairWithinReadScope: mock(
        (input: {
          readScope: AdminOrganizationResponsibilityAuthorization["readScope"];
          holderOrganizationId: number;
          targetOrganizationId: number;
        }) =>
          input.readScope.kind === "full" ||
          (input.readScope.organizationIds.includes(input.holderOrganizationId) &&
            input.readScope.organizationIds.includes(input.targetOrganizationId)),
      ),
      findOpenAssignmentForSlot: mock(
        async (): Promise<{
          id: number;
          employmentId: number;
          isManageable: boolean;
        } | null> => null,
      ),
      lockAssignmentLifecycleContextById: mock(
        async (): Promise<OrganizationResponsibilityAssignmentLifecycleContext | null> => context,
      ),
      updateLockedAssignmentLifecycle: mock(async () => ({
        ...context.assignment,
        beforeStatus: context.assignment.status,
        afterStatus: context.assignment.status,
        beforeEndTime: context.assignment.endTime,
        afterEndTime: context.assignment.endTime,
      })),
    },
    auditLogWriter: { recordAuditLog: mock(async () => undefined) },
    userDocumentInvalidation: { recordChanges: mock(async () => undefined) },
  };
  const rawUseCase = createManageOrganizationResponsibilityAssignmentLifecycleUseCase({
    clock,
    uow: createImmediateUnitOfWork(tx),
  });
  return {
    clock,
    context,
    tx,
    rawUseCase,
    useCase: withTestFullOrganizationResponsibilityAuthorization(rawUseCase),
  };
}

describe("Manage Organization Responsibility Assignment lifecycle", () => {
  beforeEach(() => mock.restore());

  test("authorizes both scoped endpoints inside the transaction before pausing", async () => {
    const { rawUseCase, tx } = createLifecycle();
    const denyMutation = mock((): never => {
      throw new Error("in-scope lifecycle must not be denied");
    });
    const authorization = {
      kind: "scoped",
      readScope: { kind: "scoped", organizationIds: [21, 22] },
      getAllowedActions: testFullOrganizationResponsibilityAuthorization.getAllowedActions,
      denyMutation,
    } satisfies AdminOrganizationResponsibilityAuthorization;

    const changed = await rawUseCase.execute({ id: 31, command: "pause" }, { authorization });

    expect(changed).toEqual({ changed: true, result: null });
    expect(tx.assignmentStore.isEndpointPairWithinReadScope).toHaveBeenCalledWith({
      readScope: authorization.readScope,
      holderOrganizationId: 21,
      targetOrganizationId: 22,
    });
    expect(denyMutation).not.toHaveBeenCalled();
    expect(tx.assignmentStore.updateLockedAssignmentLifecycle).toHaveBeenCalledTimes(1);
  });

  test("conceals every out-of-scope endpoint pair before an idempotent retry", async () => {
    const cases = [
      { holderOrganizationId: 21, targetOrganizationId: 23 },
      { holderOrganizationId: 20, targetOrganizationId: 22 },
      { holderOrganizationId: 20, targetOrganizationId: 23 },
    ] as const;

    for (const { holderOrganizationId, targetOrganizationId } of cases) {
      const { context, rawUseCase, tx } = createLifecycle(OrganizationResponsibilityAssignmentStatus.Pause);
      if (context.employment === null) throw new Error("test fixture requires holder Employment");
      context.employment.organizationId = holderOrganizationId;
      context.assignment.targetOrganizationId = targetOrganizationId;
      const concealed = new OrganizationResponsibilityAssignmentNotFoundError();
      const denyMutation = mock((): never => {
        throw concealed;
      });
      const authorization = {
        kind: "scoped",
        readScope: { kind: "scoped", organizationIds: [21, 22] },
        getAllowedActions: testFullOrganizationResponsibilityAuthorization.getAllowedActions,
        denyMutation,
      } satisfies AdminOrganizationResponsibilityAuthorization;

      const caught = await rawUseCase.execute({ id: 31, command: "pause" }, { authorization }).catch((error) => error);

      expect(caught).toBe(concealed);
      expect(denyMutation).toHaveBeenCalledWith({
        operationId: "admin.organizationResponsibility.pauseAssignment",
        resourceIdentifier: "assignment-request",
        reason: "RESOURCE_OUT_OF_SCOPE",
      });
      expect(tx.assignmentStore.updateLockedAssignmentLifecycle).not.toHaveBeenCalled();
      expect(tx.auditLogWriter.recordAuditLog).not.toHaveBeenCalled();
      expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
    }
  });

  test("atomically pauses an enabled Assignment with a minimal direct audit", async () => {
    const { clock, tx, useCase } = createLifecycle();

    expect(await useCase.execute({ id: 31, command: "pause" })).toEqual({ changed: true, result: null });

    expect(clock.nowDate).not.toHaveBeenCalled();
    expect(tx.assignmentStore.updateLockedAssignmentLifecycle).toHaveBeenCalledWith({
      assignment: expect.objectContaining({ id: 31 }),
      status: OrganizationResponsibilityAssignmentStatus.Pause,
      endTime: null,
    });
    expect(tx.auditLogWriter.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "admin.organization_responsibility_assignment.pause",
        targetType: "organization_responsibility_assignment",
        targetId: 31,
        details: {
          changed: true,
          binding: {
            employmentId: 11,
            targetOrganizationId: 22,
            typeCode: OrganizationResponsibilityTypeCode.Head,
          },
          before: {
            status: OrganizationResponsibilityAssignmentStatus.Enable,
            startTime: assignmentStartTime,
            endTime: null,
          },
          after: {
            status: OrganizationResponsibilityAssignmentStatus.Pause,
            startTime: assignmentStartTime,
            endTime: null,
          },
          cause: "direct",
        },
      }),
    );
    expect(tx.userDocumentInvalidation.recordChanges).toHaveBeenCalledWith([
      {
        kind: "organization-responsibility-assignment",
        userId: 7,
      },
    ]);
  });

  test("revalidates holder, target, and the excluding Open slot before Resume", async () => {
    const { tx, useCase } = createLifecycle(OrganizationResponsibilityAssignmentStatus.Pause);

    expect(await useCase.execute({ id: 31, command: "resume" })).toEqual({ changed: true, result: null });

    expect(tx.assignmentStore.findOpenAssignmentForSlot).toHaveBeenCalledWith({
      employmentId: 11,
      targetOrganizationId: 22,
      typeCode: OrganizationResponsibilityTypeCode.Head,
      excludeAssignmentId: 31,
      readScope: { kind: "full" },
    });
    expect(tx.assignmentStore.updateLockedAssignmentLifecycle).toHaveBeenCalledWith({
      assignment: expect.objectContaining({ id: 31 }),
      status: OrganizationResponsibilityAssignmentStatus.Enable,
      endTime: null,
    });
  });

  test("rejects Resume when its holder, target, or Open slot is unavailable", async () => {
    const unavailableHolder = createLifecycle(OrganizationResponsibilityAssignmentStatus.Pause);
    if (unavailableHolder.context.employment === null) throw new Error("test fixture requires holder Employment");
    unavailableHolder.context.employment.status = EmploymentStatus.Pause;
    expect(
      await captureRejection(
        unavailableHolder.useCase.execute({
          id: 31,
          command: "resume",
        }),
      ),
    ).toBeInstanceOf(OrganizationResponsibilityHolderEmploymentUnavailableError);

    const unavailableTarget = createLifecycle(OrganizationResponsibilityAssignmentStatus.Pause);
    if (unavailableTarget.context.targetOrganization === null)
      throw new Error("test fixture requires target Organization");
    unavailableTarget.context.targetOrganization.status = OrganizationStatus.Pause;
    expect(
      await captureRejection(
        unavailableTarget.useCase.execute({
          id: 31,
          command: "resume",
        }),
      ),
    ).toBeInstanceOf(OrganizationResponsibilityTargetOrganizationUnavailableError);

    const occupiedSlot = createLifecycle(OrganizationResponsibilityAssignmentStatus.Pause);
    occupiedSlot.tx.assignmentStore.findOpenAssignmentForSlot.mockResolvedValueOnce({
      id: 32,
      employmentId: 99,
      isManageable: true,
    });
    expect(
      await captureRejection(
        occupiedSlot.useCase.execute({
          id: 31,
          command: "resume",
        }),
      ),
    ).toBeInstanceOf(OrganizationResponsibilityAssignmentCardinalityConflictError);
  });

  test("hides an unmanageable Resume slot blocker without audit or dirty", async () => {
    const { tx, useCase } = createLifecycle(OrganizationResponsibilityAssignmentStatus.Pause);
    tx.assignmentStore.findOpenAssignmentForSlot.mockResolvedValueOnce({
      id: 999,
      employmentId: 888,
      isManageable: false,
    });
    const caught = await useCase.execute({ id: 31, command: "resume" }).catch((error) => error);
    expect(caught).toBeInstanceOf(OrganizationResponsibilityAssignmentUnmanageableConflictError);
    expect(caught.message).not.toContain("999");
    expect(caught.message).not.toContain("888");
    expect(tx.auditLogWriter.recordAuditLog).not.toHaveBeenCalled();
    expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
  });

  test("ends either Open state once with the injected transaction time", async () => {
    const { clock, tx, useCase } = createLifecycle(OrganizationResponsibilityAssignmentStatus.Pause);

    expect(await useCase.execute({ id: 31, command: "end" })).toEqual({ changed: true, result: null });

    expect(clock.nowDate).toHaveBeenCalledTimes(1);
    expect(tx.assignmentStore.updateLockedAssignmentLifecycle).toHaveBeenCalledWith({
      assignment: expect.objectContaining({ id: 31 }),
      status: OrganizationResponsibilityAssignmentStatus.Disable,
      endTime: now,
    });
    expect(tx.auditLogWriter.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "admin.organization_responsibility_assignment.end",
        details: expect.objectContaining({
          after: {
            status: OrganizationResponsibilityAssignmentStatus.Disable,
            startTime: assignmentStartTime,
            endTime: now,
          },
        }),
      }),
    );
  });

  test("retains target-state intent audit without time, Dirty, or writes", async () => {
    const cases = [
      [OrganizationResponsibilityAssignmentStatus.Pause, "pause"],
      [OrganizationResponsibilityAssignmentStatus.Enable, "resume"],
      [OrganizationResponsibilityAssignmentStatus.Disable, "end"],
    ] as const;

    for (const [status, command] of cases) {
      const { clock, tx, useCase } = createLifecycle(status);
      expect(await useCase.execute({ id: 31, command })).toEqual({ changed: false, result: null });
      expect(clock.nowDate).not.toHaveBeenCalled();
      expect(tx.assignmentStore.updateLockedAssignmentLifecycle).not.toHaveBeenCalled();
      expect(tx.auditLogWriter.recordAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          details: expect.objectContaining({ changed: false }),
        }),
      );
      expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
    }
  });

  test("returns the stable not-found error before any mutation", async () => {
    const { tx, useCase } = createLifecycle();
    tx.assignmentStore.lockAssignmentLifecycleContextById.mockResolvedValueOnce(null);

    expect(await captureRejection(useCase.execute({ id: 404, command: "pause" }))).toBeInstanceOf(
      OrganizationResponsibilityAssignmentNotFoundError,
    );
    expect(tx.assignmentStore.updateLockedAssignmentLifecycle).not.toHaveBeenCalled();
  });

  test("does not audit or dirty a failed locked update", async () => {
    const { tx, useCase } = createLifecycle();
    const failure = new Error("Locked assignment update affected no row");
    tx.assignmentStore.updateLockedAssignmentLifecycle.mockRejectedValueOnce(failure);
    const caught = await useCase.execute({ id: 31, command: "pause" }).catch((error) => error);
    expect(caught).toBe(failure);
    expect(tx.auditLogWriter.recordAuditLog).not.toHaveBeenCalled();
    expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
  });
});
