import { expect, test } from "bun:test";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import { UserNotFoundError } from "@backend/directory/domain/user";
import {
  EmploymentAlreadyExistsError,
  EmploymentNotFoundError,
  EmploymentOrganizationScopeMismatchError,
} from "@backend/surfaces/admin/services/employment/contracts";
import { PositionNotFoundError } from "@backend/surfaces/admin/services/position/contracts";
import {
  employmentOrganization,
  employmentPosition,
  employmentRecord,
  employmentUser,
} from "@backend/surfaces/admin/testing/employment";
import { createImmediateUnitOfWork, unexpectedTestCall } from "@backend/surfaces/admin/testing/fakes";
import { OrganizationStatus, PositionStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { createTransferEmploymentUseCase } from "../transfer-employment.use-case";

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
    context = source,
    locked = [employmentRecord],
    expectedError,
  }) => {
    const useCase = createTransferEmploymentUseCase({
      clock: { nowDate: unexpectedTestCall },
      uow: createImmediateUnitOfWork({
        employmentStore: {
          getEmploymentLifecycleContextById: async () => context,
          lockEmploymentsByIds: async () => [...locked],
          getOpenPrimaryEmploymentIdsByUserId: unexpectedTestCall,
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
          lockAssignmentsForEmployment: async () => [],
          endOpenAssignmentsForEmployment: unexpectedTestCall,
        },
        auditLogWriter: { recordAuditLog: unexpectedTestCall },
        userDocumentInvalidation: { recordChanges: unexpectedTestCall },
      }),
    });
    expect(
      await captureRejection(
        useCase.execute({
          employmentId: 4,
          newOrgCode: "DEST",
          newPosCode: "DEST-POS",
          expectedAncestorOrgCode: "COMPANY",
          isPrimary: false,
        }),
      ),
    ).toBeInstanceOf(expectedError);
  },
);
