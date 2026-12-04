import { expect, test } from "bun:test";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import {
  EmploymentAlreadyExistsError,
  EmploymentOrganizationScopeMismatchError,
} from "@backend/surfaces/admin/services/employment/contracts";
import { PositionNotFoundError } from "@backend/surfaces/admin/services/position/contracts";
import {
  employmentOrganization,
  employmentPosition,
  employmentRecord,
} from "@backend/surfaces/admin/testing/employment";
import { createImmediateUnitOfWork, unexpectedTestCall } from "@backend/surfaces/admin/testing/fakes";
import { EmploymentStatus, OrganizationStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { createChangeEmploymentAvailabilityUseCase } from "../change-employment-availability.use-case";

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
    const useCase = createChangeEmploymentAvailabilityUseCase({
      clock: { nowDate: unexpectedTestCall },
      uow: createImmediateUnitOfWork({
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
        userDocumentInvalidation: { recordChanges: unexpectedTestCall },
      }),
    });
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
