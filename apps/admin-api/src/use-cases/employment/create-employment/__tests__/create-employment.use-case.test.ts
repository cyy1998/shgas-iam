import { expect, test } from "bun:test";
import { EmploymentOrganizationScopeMismatchError } from "@admin-api/services/employment/contracts";
import { PositionNotFoundError } from "@admin-api/services/position/contracts";
import { employmentOrganization, employmentPosition, employmentUser } from "@admin-api/test/employment";
import { createImmediateUnitOfWork, unexpectedTestCall } from "@admin-api/test/fakes";
import { OrganizationStatus, PositionStatus } from "@iam/contracts-core";
import { OrganizationNotFoundError } from "@iam/domain/organization";
import { UserNotFoundError } from "@iam/domain/user";
import { captureRejection } from "@iam/test-support/assertions";
import { createCreateEmploymentUseCase } from "../create-employment.use-case";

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
    const useCase = createCreateEmploymentUseCase({
      clock: { nowDate: unexpectedTestCall },
      uow: createImmediateUnitOfWork({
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
        userDocumentInvalidation: { recordChanges: unexpectedTestCall },
      }),
    });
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
