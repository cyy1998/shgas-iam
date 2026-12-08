import { expect, test } from "bun:test";
import {
  createSourceCommandTestUnitOfWork,
  unexpectedTestCall,
} from "@backend/directory/admin/__tests__/source-command-fixture";
import { OrganizationResponsibilityAssignmentUnmanageableConflictError } from "@backend/directory/domain/organization-responsibility";
import { createManageOrganizationResponsibilityAssignmentLifecycleUseCase } from "@backend/directory/organization-responsibility/internal/lifecycle";
import {
  EmploymentStatus,
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationStatus,
} from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { testFullOrganizationResponsibilityAuthorization } from "./authorization-fixture";

test("Resume conceals the identity of an unmanageable Assignment blocking the slot", async () => {
  const useCase = createManageOrganizationResponsibilityAssignmentLifecycleUseCase(
    {
      clock: { nowDate: () => new Date("2026-08-20T08:00:00Z") },
      uow: createSourceCommandTestUnitOfWork(),
      recordUserDocumentChanges: unexpectedTestCall,
    },
    () => ({
      assignmentStore: {
        isEndpointPairWithinReadScope: () => true,
        findOpenAssignmentForSlot: async () => ({ id: 999, employmentId: 888, isManageable: false }),
        lockAssignmentLifecycleContextById: async () => ({
          assignment: {
            id: 31,
            employmentId: 11,
            targetOrganizationId: 22,
            typeCode: "head",
            status: OrganizationResponsibilityAssignmentStatus.Pause,
            startTime: new Date("2026-08-20"),
            endTime: null,
          },
          type: { assignmentCardinality: OrganizationResponsibilityAssignmentCardinality.Single, enabled: true },
          employment: { userId: 7, organizationId: 21, status: EmploymentStatus.Enable, isDelete: false },
          targetOrganization: { status: OrganizationStatus.Enable, isDelete: false },
        }),
        updateLockedAssignmentLifecycle: unexpectedTestCall,
      },
      auditLogWriter: { recordAuditLog: unexpectedTestCall },
    }),
  );
  const failure = await captureRejection(
    useCase.execute({ id: 31, command: "resume" }, { authorization: testFullOrganizationResponsibilityAuthorization }),
  );
  expect(failure).toBeInstanceOf(OrganizationResponsibilityAssignmentUnmanageableConflictError);
  expect(String(failure)).not.toMatch(/999|888/);
});
