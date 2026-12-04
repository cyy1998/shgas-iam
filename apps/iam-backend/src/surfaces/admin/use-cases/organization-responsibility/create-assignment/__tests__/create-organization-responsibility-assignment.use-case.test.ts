import { expect, test } from "bun:test";
import { OrganizationResponsibilityTargetOrganizationUnavailableError } from "@backend/directory/domain/organization-responsibility";
import { createImmediateUnitOfWork, unexpectedTestCall } from "@backend/surfaces/admin/testing/fakes";
import { EmploymentStatus, OrganizationResponsibilityTypeCode, OrganizationStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { testFullOrganizationResponsibilityAuthorization } from "../../../../testing/admin-authorization";
import { createCreateOrganizationResponsibilityAssignmentUseCase } from "../create-assignment.use-case";

test("rejects a paused target Organization before recording an Assignment", async () => {
  const useCase = createCreateOrganizationResponsibilityAssignmentUseCase({
    clock: { nowDate: () => new Date("2026-08-20") },
    uow: createImmediateUnitOfWork({
      assignmentStore: {
        findOpenAssignmentForSlot: unexpectedTestCall,
        createAssignmentRecord: unexpectedTestCall,
        isEndpointPairWithinReadScope: () => true,
      },
      employmentReader: {
        getEmploymentForResponsibilityById: async () => ({
          id: 11,
          userId: 7,
          organizationId: 12,
          status: EmploymentStatus.Enable,
          isDelete: false,
        }),
      },
      organizationReader: {
        getOrganizationForResponsibilityByCode: async () => ({
          id: 22,
          orgCode: "TARGET",
          status: OrganizationStatus.Pause,
          isDelete: false,
        }),
      },
      auditLogWriter: { recordAuditLog: unexpectedTestCall },
      userDocumentInvalidation: { recordChanges: unexpectedTestCall },
    }),
  });
  const failure = await captureRejection(
    useCase.execute(
      { employmentId: 11, targetOrganizationCode: "TARGET", typeCode: OrganizationResponsibilityTypeCode.Head },
      { authorization: testFullOrganizationResponsibilityAuthorization },
    ),
  );
  expect(failure).toBeInstanceOf(OrganizationResponsibilityTargetOrganizationUnavailableError);
});
