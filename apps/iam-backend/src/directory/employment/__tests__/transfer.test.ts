import { expect, test } from "bun:test";
import {
  createSourceCommandTestUnitOfWork,
  unexpectedTestCall,
} from "@backend/directory/admin/__tests__/source-command-fixture";
import {
  EmploymentAlreadyExistsError,
  EmploymentInvalidPeriodError,
  EmploymentNotFoundError,
  EmploymentOrganizationScopeMismatchError,
  PositionNotFoundError,
} from "@backend/directory/domain/employment/errors";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import { UserNotFoundError } from "@backend/directory/domain/user";
import { createTransferEmploymentUseCase } from "@backend/directory/employment/internal/transfer";
import { OrganizationStatus, PositionStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import {
  employmentFixtureDate,
  employmentOrganization,
  employmentPosition,
  employmentRecord,
  employmentUser,
} from "./fixture";

const organization = { ...employmentOrganization, id: 20, orgCode: "DEST" };
const position = { ...employmentPosition, id: 30, posCode: "DEST-POS" };
const source = { employment: employmentRecord, organization: employmentOrganization, position: employmentPosition };

test.each([
  { name: "missing source User", user: null, expectedError: UserNotFoundError },
  {
    name: "disabled destination organization",
    targetOrg: { ...organization, status: OrganizationStatus.Disable },
    expectedError: OrganizationNotFoundError,
  },
  {
    name: "deleted destination organization",
    targetOrg: { ...organization, isDelete: true },
    expectedError: OrganizationNotFoundError,
  },
  {
    name: "disabled destination position",
    targetPos: { ...position, status: PositionStatus.Disable },
    expectedError: PositionNotFoundError,
  },
  {
    name: "deleted destination position",
    targetPos: { ...position, isDelete: true },
    expectedError: PositionNotFoundError,
  },
  { name: "out-of-scope destination", withinScope: false, expectedError: EmploymentOrganizationScopeMismatchError },
  { name: "duplicate Open Employment", duplicate: true, expectedError: EmploymentAlreadyExistsError },
  { name: "invalid period", endTime: "2020-01-01", expectedError: EmploymentInvalidPeriodError },
  { name: "legacy tombstone", context: null, expectedError: EmploymentNotFoundError },
  { name: "source missing after locking", locked: [], expectedError: EmploymentNotFoundError },
])(
  "rejects transfer with $name before ending the source",
  async ({
    user = employmentUser,
    targetOrg = organization,
    targetPos = position,
    withinScope = true,
    duplicate = false,
    endTime,
    context = source,
    locked = [employmentRecord],
    expectedError,
  }) => {
    const useCase = createTransferEmploymentUseCase(
      {
        clock: { nowDate: endTime === undefined ? unexpectedTestCall : () => employmentFixtureDate },
        uow: createSourceCommandTestUnitOfWork(),
        recordUserDocumentChanges: unexpectedTestCall,
      },
      () => ({
        employmentStore: {
          lockEmploymentById: async () => (context === null ? null : (locked[0] ?? null)),
          lockEmploymentsByIds: unexpectedTestCall,
          selectEmploymentAndOpenPrimaryIds: unexpectedTestCall,
          getEmploymentParents: unexpectedTestCall,
          getOpenEmploymentByUserOrgPosId: async (userId, orgId, posId, exceptId) =>
            duplicate && userId === 1 && orgId === 20 && posId === 30 && exceptId === 4
              ? { ...employmentRecord, id: 9, orgId, posId }
              : null,
          updateEmploymentRecord: unexpectedTestCall,
          createEmploymentRecord: unexpectedTestCall,
        },
        organizationReader: {
          getOrganizationByCode: async () => targetOrg,
          isOrganizationDescendantOf: async () => withinScope,
        },
        positionReader: { getPositionByCode: async () => targetPos },
        userReader: { getUserByIdForAdmin: async () => user },
        responsibilityParentLifecycle: {
          lockAssignmentsForEmployment: unexpectedTestCall,
          endOpenAssignmentsForEmployment: unexpectedTestCall,
        },
        auditLogWriter: { recordAuditLog: unexpectedTestCall },
      }),
    );
    expect(
      await captureRejection(
        useCase.execute({
          employmentId: 4,
          newOrgCode: "DEST",
          newPosCode: "DEST-POS",
          expectedAncestorOrgCode: "COMPANY",
          isPrimary: false,
          endTime,
        }),
      ),
    ).toBeInstanceOf(expectedError);
  },
);
