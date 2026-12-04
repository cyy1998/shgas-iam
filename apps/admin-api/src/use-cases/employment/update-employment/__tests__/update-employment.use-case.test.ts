import { expect, mock, test } from "bun:test";
import { createImmediateUnitOfWork } from "@admin-api/test/fakes";
import {
  EmploymentStatus,
  OrganizationLevel,
  OrganizationType,
  PositionStatus,
  UserStatus,
  UserType,
} from "@iam/contracts";
import type { EmploymentDetail } from "@iam/domain/employment";
import { captureRejection } from "@iam/test-support/assertions";
import { createUpdateEmploymentUseCase } from "../update-employment.use-case";

const date = new Date("2026-12-01T00:00:00Z");
const employment: EmploymentDetail = {
  id: 4,
  userId: 1,
  orgId: 2,
  posId: 3,
  isPrimary: true,
  status: EmploymentStatus.Enable,
  startTime: "2026-01-01",
  endTime: null,
  description: null,
  isDelete: false,
  createTime: date,
  updateTime: date,
  user: {
    id: 1,
    username: "worker",
    name: "Worker",
    wxId: null,
    mobile: null,
    password: null,
    orderNum: 0,
    userType: UserType.Formal,
    status: UserStatus.Enable,
    isDelete: false,
    createTime: date,
    updateTime: date,
  },
  position: {
    id: 3,
    posCode: "DEV",
    posName: "Developer",
    status: PositionStatus.Enable,
    description: null,
    isDelete: false,
    createTime: date,
    updateTime: date,
  },
  organization: {
    assignedOrg: {
      id: 2,
      orgCode: "TEAM",
      orgName: "Team",
      level: OrganizationLevel.One,
      orgType: OrganizationType.Department,
      parentId: -1,
      isVirtual: false,
      isEntity: true,
      pathIndex: 0,
      distanceToAssignedOrg: 0,
    },
    fullOrgPath: [],
    companyNodes: [],
  },
};

function fixture() {
  const updateEmploymentRecord = mock<() => Promise<{ id: number } | null>>(async () => ({ id: employment.id }));
  const recordAuditLog = mock(async () => {});
  const recordChanges = mock(async () => {});
  const endOpenAssignmentsForEmployment = mock(async () => false);
  const useCase = createUpdateEmploymentUseCase({
    clock: { nowDate: () => date },
    uow: createImmediateUnitOfWork({
      employmentStore: { lockEmploymentByIdForAdmin: async () => employment, updateEmploymentRecord },
      auditLogWriter: { recordAuditLog },
      userDocumentInvalidation: { recordChanges },
      responsibilityParentLifecycle: {
        lockAssignmentsForEmployment: async () => [],
        pauseEnabledAssignmentsForEmployment: async () => false,
        endOpenAssignmentsForEmployment,
      },
    }),
  });
  return {
    execute: useCase.execute,
    updateEmploymentRecord,
    recordAuditLog,
    recordChanges,
    endOpenAssignmentsForEmployment,
  };
}

test("a same-value edit and a missing write both leave audit and publication unchanged", async () => {
  const { execute, updateEmploymentRecord, recordAuditLog, recordChanges } = fixture();
  expect(await execute({ employmentId: 4, description: null })).toEqual({ changed: false, result: null });
  expect(updateEmploymentRecord).not.toHaveBeenCalled();
  updateEmploymentRecord.mockResolvedValueOnce(null);
  expect(await captureRejection(execute({ employmentId: 4, description: "new" }))).toBeInstanceOf(Error);
  expect(recordAuditLog).not.toHaveBeenCalled();
  expect(recordChanges).not.toHaveBeenCalled();
});

test("an edit crossing the cutoff ends the employment and its open responsibilities together", async () => {
  const { execute, updateEmploymentRecord, recordAuditLog, recordChanges, endOpenAssignmentsForEmployment } = fixture();
  expect(await execute({ employmentId: 4, endTime: "2026-11-30", description: "correction" })).toEqual({
    changed: true,
    result: null,
  });
  expect(updateEmploymentRecord).toHaveBeenCalledWith(
    4,
    expect.objectContaining({
      status: EmploymentStatus.Disable,
      isPrimary: false,
      endTime: "2026-12-01",
      description: "correction",
    }),
  );
  expect(endOpenAssignmentsForEmployment).toHaveBeenCalledWith(
    expect.objectContaining({ employmentId: 4, endTime: date }),
  );
  expect(recordAuditLog).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "admin.employment.update",
      details: expect.objectContaining({ cause: "editPeriod", toStatus: EmploymentStatus.Disable }),
    }),
  );
  expect(recordChanges).toHaveBeenCalledWith([{ kind: "employment", userId: 1 }]);
});
