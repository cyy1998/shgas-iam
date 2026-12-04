import { expect, test } from "bun:test";
import {
  createSourceCommandTestUnitOfWork,
  unexpectedTestCall,
} from "@backend/directory/admin/__tests__/source-command-fixture";
import {
  EmploymentAlreadyExistsError,
  EmploymentOrganizationScopeMismatchError,
  PositionNotFoundError,
} from "@backend/directory/domain/employment/errors";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import { createChangeEmploymentAvailabilityUseCase } from "@backend/directory/employment/internal/availability";
import { EmploymentStatus, OrganizationStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { employmentOrganization, employmentPosition, employmentRecord } from "./fixture";

test.each([
  {
    name: "disabled organization",
    organization: { ...employmentOrganization, status: OrganizationStatus.Disable },
    expectedError: OrganizationNotFoundError,
  },
  {
    name: "deleted position",
    position: { ...employmentPosition, isDelete: true },
    expectedError: PositionNotFoundError,
  },
  { name: "out-of-scope organization", withinScope: false, expectedError: EmploymentOrganizationScopeMismatchError },
  {
    name: "duplicate Open Employment",
    conflict: { ...employmentRecord, id: 9 },
    expectedError: EmploymentAlreadyExistsError,
  },
])(
  "rejects Resume with $name before the locked write",
  async ({
    organization = employmentOrganization,
    position = employmentPosition,
    withinScope = true,
    conflict = null,
    expectedError,
  }) => {
    const useCase = createChangeEmploymentAvailabilityUseCase(
      {
        clock: { nowDate: unexpectedTestCall },
        uow: createSourceCommandTestUnitOfWork(),
        recordUserDocumentChanges: unexpectedTestCall,
      },
      () => ({
        employmentStore: {
          lockEmploymentLifecycleContextById: async () => ({
            employment: { ...employmentRecord, status: EmploymentStatus.Pause },
            organization,
            position,
          }),
          getOpenEmploymentByUserOrgPosId: async () => conflict,
          updateEmploymentRecord: unexpectedTestCall,
        },
        organizationReader: { isOrganizationDescendantOf: async () => withinScope },
        responsibilityParentLifecycle: {
          lockAssignmentsForEmployment: unexpectedTestCall,
          endOpenAssignmentsForEmployment: unexpectedTestCall,
          pauseEnabledAssignmentsForEmployment: unexpectedTestCall,
        },
        auditLogWriter: { recordAuditLog: unexpectedTestCall },
      }),
    );
    expect(
      await captureRejection(
        useCase.execute({
          command: "resume",
          employmentId: 4,
          expectedAncestorOrgCode: "COMPANY",
        }),
      ),
    ).toBeInstanceOf(expectedError);
  },
);
