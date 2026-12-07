import { expect, test } from "bun:test";
import {
  createSourceCommandTestUnitOfWork,
  unexpectedTestCall,
} from "@backend/directory/admin/__tests__/source-command-fixture";
import { OrganizationResponsibilityTargetOrganizationUnavailableError } from "@backend/directory/domain/organization-responsibility";
import { createCreateOrganizationResponsibilityAssignmentUseCase } from "@backend/directory/organization-responsibility/internal/create";
import {
  EmploymentStatus,
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationStatus,
} from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { testFullOrganizationResponsibilityAuthorization } from "./authorization-fixture";

test("rejects a paused target Organization before recording an Assignment", async () => {
  const useCase = createCreateOrganizationResponsibilityAssignmentUseCase(
    {
      clock: { nowDate: () => new Date("2026-08-20") },
      uow: createSourceCommandTestUnitOfWork(),
      recordUserDocumentChanges: unexpectedTestCall,
    },
    () => ({
      assignmentStore: {
        lockTypeByCodeForShare: async (code) => ({
          id: 1,
          code,
          name: "负责人",
          description: null,
          enabled: true,
          displayOrder: 0,
          assignmentCardinality: OrganizationResponsibilityAssignmentCardinality.Single,
          createTime: new Date("2026-08-20"),
          updateTime: new Date("2026-08-20"),
        }),
        findOpenAssignmentForSlot: unexpectedTestCall,
        createAssignmentRecord: unexpectedTestCall,
        isEndpointPairWithinReadScope: () => true,
        getEmploymentForResponsibilityById: async () => ({
          id: 11,
          userId: 7,
          organizationId: 12,
          status: EmploymentStatus.Enable,
          isDelete: false,
        }),
        getOrganizationForResponsibilityByCode: async () => ({
          id: 22,
          orgCode: "TARGET",
          status: OrganizationStatus.Pause,
          isDelete: false,
        }),
      },
      auditLogWriter: { recordAuditLog: unexpectedTestCall },
    }),
  );
  const failure = await captureRejection(
    useCase.execute(
      { employmentId: 11, targetOrganizationCode: "TARGET", typeCode: "head" },
      { authorization: testFullOrganizationResponsibilityAuthorization },
    ),
  );
  expect(failure).toBeInstanceOf(OrganizationResponsibilityTargetOrganizationUnavailableError);
});
