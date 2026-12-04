import { expect, mock, test } from "bun:test";
import type { EmploymentDetail } from "@backend/surfaces/admin/services/employment/contracts";
import {
  employmentFixtureDate,
  employmentOrganization,
  employmentPosition,
  employmentRecord,
  employmentUser,
} from "@backend/surfaces/admin/testing/employment";
import { createImmediateUnitOfWork } from "@backend/surfaces/admin/testing/fakes";
import { captureRejection } from "@iam/test-support/assertions";
import { createUpdateEmploymentUseCase } from "../update-employment.use-case";

const employment: EmploymentDetail = {
  ...employmentRecord,
  user: employmentUser,
  position: employmentPosition,
  organization: {
    assignedOrg: { ...employmentOrganization, pathIndex: 0, distanceToAssignedOrg: 0 },
    fullOrgPath: [],
    companyNodes: [],
  },
};

function fixture() {
  const updateEmploymentRecord = mock<() => Promise<{ id: number } | null>>(async () => ({ id: employment.id }));
  const recordAuditLog = mock(async () => {});
  const recordChanges = mock(async () => {});
  const useCase = createUpdateEmploymentUseCase({
    clock: { nowDate: () => employmentFixtureDate },
    uow: createImmediateUnitOfWork({
      employmentStore: { lockEmploymentByIdForAdmin: async () => employment, updateEmploymentRecord },
      auditLogWriter: { recordAuditLog },
      userDocumentInvalidation: { recordChanges },
      responsibilityParentLifecycle: {
        lockAssignmentsForEmployment: async () => [],
        pauseEnabledAssignmentsForEmployment: async () => false,
        endOpenAssignmentsForEmployment: async () => false,
      },
    }),
  });
  return {
    execute: useCase.execute,
    updateEmploymentRecord,
    recordAuditLog,
    recordChanges,
  };
}

test("a same-value edit and a missing write both leave audit and publication unchanged", async () => {
  const { execute, updateEmploymentRecord, recordAuditLog, recordChanges } = fixture();
  expect(await execute({ employmentId: 4, description: null })).toEqual({ changed: false, result: null });
  expect(updateEmploymentRecord).not.toHaveBeenCalled();
  updateEmploymentRecord.mockResolvedValueOnce(null);
  expect(await captureRejection(execute({ employmentId: 4, description: "new" }))).toMatchObject({
    message: "Locked Employment update returned no row",
  });
  expect(recordAuditLog).not.toHaveBeenCalled();
  expect(recordChanges).not.toHaveBeenCalled();
});
