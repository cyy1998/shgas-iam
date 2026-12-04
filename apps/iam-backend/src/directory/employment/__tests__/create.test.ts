import { expect, test } from "bun:test";
import {
  createSourceCommandTestUnitOfWork,
  unexpectedTestCall,
} from "@backend/directory/admin/__tests__/source-command-fixture";
import {
  EmploymentOrganizationScopeMismatchError,
  PositionNotFoundError,
} from "@backend/directory/domain/employment/errors";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import { UserNotFoundError } from "@backend/directory/domain/user";
import { createCreateEmploymentUseCase } from "@backend/directory/employment/internal/create";
import { OrganizationStatus, PositionStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { employmentOrganization, employmentPosition, employmentUser } from "./fixture";

test.each([
  { name: "missing user", user: null, expectedError: UserNotFoundError },
  { name: "deleted user", user: { ...employmentUser, isDelete: true }, expectedError: UserNotFoundError },
  {
    name: "disabled organization",
    organization: { ...employmentOrganization, status: OrganizationStatus.Disable },
    expectedError: OrganizationNotFoundError,
  },
  {
    name: "disabled position",
    position: { ...employmentPosition, status: PositionStatus.Disable },
    expectedError: PositionNotFoundError,
  },
  { name: "out-of-scope organization", withinScope: false, expectedError: EmploymentOrganizationScopeMismatchError },
])(
  "rejects creation with $name before writing an Employment",
  async ({
    user = employmentUser,
    organization = employmentOrganization,
    position = employmentPosition,
    withinScope = true,
    expectedError,
  }) => {
    const useCase = createCreateEmploymentUseCase(
      {
        clock: { nowDate: unexpectedTestCall },
        uow: createSourceCommandTestUnitOfWork(),
        recordUserDocumentChanges: unexpectedTestCall,
      },
      () => ({
        employmentStore: {
          createEmploymentRecord: unexpectedTestCall,
          getOpenEmploymentByUserOrgPosId: unexpectedTestCall,
          getOpenPrimaryEmploymentIdsByUserId: unexpectedTestCall,
          lockEmploymentsByIds: unexpectedTestCall,
          updateEmploymentRecord: unexpectedTestCall,
        },
        organizationReader: {
          getOrganizationByCode: async () => organization,
          isOrganizationDescendantOf: async () => withinScope,
        },
        positionReader: { getPositionByCode: async () => position },
        userReader: { getUserByUsernameForAdmin: async () => user },
        auditLogWriter: { recordAuditLog: unexpectedTestCall },
      }),
    );
    const failure = await captureRejection(
      useCase.execute({
        username: "worker",
        orgCode: "TEAM",
        posCode: "DEV",
        expectedAncestorOrgCode: "COMPANY",
      }),
    );
    expect(failure).toBeInstanceOf(expectedError);
  },
);
