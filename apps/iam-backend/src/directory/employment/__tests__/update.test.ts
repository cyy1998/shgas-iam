import { expect, mock, test } from "bun:test";
import { createSourceCommandTestUnitOfWork } from "@backend/directory/admin/__tests__/source-command-fixture";
import type { EmploymentDetail } from "@backend/directory/employment/admin-schema";
import { createUpdateEmploymentUseCase } from "@backend/directory/employment/internal/update";
import { captureRejection } from "@iam/test-support/assertions";
import {
  employmentFixtureDate,
  employmentOrganization,
  employmentPosition,
  employmentRecord,
  employmentUser,
} from "./fixture";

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
  const useCase = createUpdateEmploymentUseCase(
    {
      clock: { nowDate: () => employmentFixtureDate },
      uow: createSourceCommandTestUnitOfWork(),
      recordUserDocumentChanges: recordChanges,
    },
    () => ({
      employmentStore: {
        lockEmploymentById: async () => employmentRecord,
        getEmploymentAuditRelations: async () => employment,
        updateEmploymentRecord,
      },
      auditLogWriter: { recordAuditLog },

      responsibilityParentLifecycle: {
        lockAssignmentsForEmployment: async () => [],
        pauseEnabledAssignmentsForEmployment: async () => false,
        endOpenAssignmentsForEmployment: async () => false,
      },
    }),
  );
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
