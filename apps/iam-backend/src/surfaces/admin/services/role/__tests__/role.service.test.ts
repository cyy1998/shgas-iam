import { expect, test } from "bun:test";
import { InvalidRoleAssignmentScopeError } from "@backend/surfaces/admin/services/role/contracts";
import { createImmediateUnitOfWork, unexpectedTestCall } from "@backend/surfaces/admin/testing/fakes";
import { RoleAssignmentTargetType, RoleKind, RoleStatus, RoleType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { createRoleService } from "../role.service";

const now = new Date("2026-01-01");
const role = {
  id: 1,
  roleCode: "portal-admin",
  roleName: "Portal Admin",
  roleKind: RoleKind.Basic,
  roleType: RoleType.Client,
  clientId: 10,
  status: RoleStatus.Enable,
  description: null,
  isDelete: false,
  createTime: now,
  updateTime: now,
  client: { id: 10, clientCode: "portal", clientName: "Portal", status: 1 },
  assignmentCount: 0,
};

const positionAssignment = {
  id: 100,
  roleId: 1,
  targetType: RoleAssignmentTargetType.Position,
  targetId: 30,
  includeDescendants: false,
  createTime: now,
  updateTime: now,
  target: { id: 30, code: "POS", name: "Position", status: 1, description: null },
};

function fixture(assignment: typeof positionAssignment | null) {
  return createRoleService({
    roleRepository: {
      getRoleByCode: unexpectedTestCall,
      getRoleInclusions: unexpectedTestCall,
      searchRolesPaged: unexpectedTestCall,
      searchAssignmentsPaged: unexpectedTestCall,
    },
    uow: createImmediateUnitOfWork({
      roleRepository: {
        getRoleByCode: async () => role,
        lockRoleByCode: async () => role,
        lockAssignmentByIdForRole: async () => assignment,
        countAssignmentsByRoleId: unexpectedTestCall,
        createAssignment: unexpectedTestCall,
        createRole: unexpectedTestCall,
        deleteAssignment: unexpectedTestCall,
        getAssignableEmploymentById: unexpectedTestCall,
        getAssignableOrganizationByCode: unexpectedTestCall,
        getAssignablePositionByCode: async () => positionAssignment.target,
        lockClientForRoleCreation: unexpectedTestCall,
        lockRoleInclusionGraph: unexpectedTestCall,
        deleteRoleInclusions: unexpectedTestCall,
        getUndeletedRoleIds: unexpectedTestCall,
        wouldCreateRoleInclusionCycle: unexpectedTestCall,
        applyRoleInclusionPatch: unexpectedTestCall,
        softDeleteRoleByCode: unexpectedTestCall,
        updateAssignmentScope: unexpectedTestCall,
        updateRoleByCode: unexpectedTestCall,
      },
      auditService: { recordAuditLog: unexpectedTestCall },
      userDocumentInvalidation: { recordChanges: unexpectedTestCall },
    }),
  });
}

test("only Organization Role Assignments accept descendant scope", async () => {
  const service = fixture(positionAssignment);
  const createFailure = await captureRejection(
    service.createAssignment("portal-admin", {
      targetType: RoleAssignmentTargetType.Position,
      posCode: "POS",
      includeDescendants: true,
    }),
  );
  expect(createFailure).toBeInstanceOf(InvalidRoleAssignmentScopeError);
  const updateFailure = await captureRejection(service.updateAssignmentScope("portal-admin", 100, true));
  expect(updateFailure).toBeInstanceOf(InvalidRoleAssignmentScopeError);
});

test("an assignment that disappears before its scope update returns 404", async () => {
  const service = fixture(null);
  expect(await captureRejection(service.updateAssignmentScope("portal-admin", 999, false))).toMatchObject({
    httpStatus: 404,
  });
});
