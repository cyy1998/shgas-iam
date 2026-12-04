import { expect, mock, test } from "bun:test";
import { UserNotFoundError } from "@backend/directory/domain/user";
import { createAdminAuthorizationPolicy } from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.policy";
import { createImmediateUnitOfWork, unexpectedTestCall } from "@backend/surfaces/admin/testing/fakes";
import { UserStatus, UserType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { createUserService } from "../user.service";

const now = new Date("2026-01-01");
const user = {
  id: 1,
  subjectIdentifier: "00000000-0000-4000-8000-000000000001",
  username: "zhangsan",
  wxId: null,
  name: "张三",
  password: null,
  mobile: null,
  userType: UserType.Formal,
  orderNum: 0,
  status: UserStatus.Enable,
  isDelete: false,
  customAttributes: {},
  createTime: now,
  updateTime: now,
};

function fixture(target: typeof user | null) {
  const readUser = async () => target;
  const getOpenEmploymentOrganizationIdsByUserId = async () => [10];
  const resolveEffectiveRoles = mock(unexpectedTestCall);
  const recordAuditLog = mock(unexpectedTestCall);
  const service = createUserService({
    userRepository: {
      getAnyUserByUsername: unexpectedTestCall,
      getUserBySubjectIdentifierForPermittedAdmin: unexpectedTestCall,
      getUserByUsernameForAdmin: readUser,
      getUserByUsernameIncludingDeletedForAuthorization: readUser,
      getOpenEmploymentOrganizationIdsByUserId,
      listWecomExternalBindings: unexpectedTestCall,
      searchUsersFuzzyPaged: unexpectedTestCall,
    },
    customAttributeDefinitions: { list: unexpectedTestCall },
    employmentRepository: { getAllEmploymentsByUserIdForAdmin: unexpectedTestCall },
    roleAssignmentResolver: { resolveEffectiveRoles },
    roleRepository: { getRoleNamesByIds: unexpectedTestCall },
    passwordHasher: { hashPassword: unexpectedTestCall },
    random: { password: unexpectedTestCall, uuid: unexpectedTestCall },
    sessionRevocation: { revokeUserSessions: unexpectedTestCall },
    subjectAccessLifecycle: {
      run: (input) =>
        input.mutate({
          subjectIdentifier: user.subjectIdentifier,
          transitionId: "10000000-0000-4000-8000-000000000001",
          ownerToken: "10000000-0000-4000-8000-000000000002",
        }),
    },
    uow: createImmediateUnitOfWork({
      userRepository: {
        getAnyUserByUsername: unexpectedTestCall,
        getUserByUsernameForAdmin: unexpectedTestCall,
        getUserByUsernameIncludingDeletedForAuthorization: unexpectedTestCall,
        lockUserByUsername: readUser,
        getOpenEmploymentOrganizationIdsByUserId,
        setUserForAdmin: unexpectedTestCall,
        updateUserByUsername: async () => null,
        hasOpenClientDelegationsByUserId: unexpectedTestCall,
        countOpenEmploymentsByUsername: unexpectedTestCall,
        softDeleteUserByUsername: unexpectedTestCall,
        setPassword: unexpectedTestCall,
        unlinkWecom: unexpectedTestCall,
        lockWecomExternalBinding: unexpectedTestCall,
        revokeWecomExternalBinding: unexpectedTestCall,
        revokeAllWecomExternalBindings: unexpectedTestCall,
      },
      customAttributeDefinitions: { lockForValues: unexpectedTestCall },
      auditService: { recordAuditLog },
      userDocumentInvalidation: { recordChanges: unexpectedTestCall },
      subjectAccessMutation: { runMutation: (_receipt, mutate) => mutate() },
    }),
  });
  return { service, resolveEffectiveRoles, recordAuditLog };
}

test("returns User not found before resolving effective roles", async () => {
  const { service, resolveEffectiveRoles } = fixture(null);
  expect(await captureRejection(service.getUserDetailByUsernameForAdmin("missing"))).toBeInstanceOf(UserNotFoundError);
  expect(resolveEffectiveRoles).not.toHaveBeenCalled();
});

test("logs the status operation when a scoped User write loses its target", async () => {
  const warn = mock();
  const policy = createAdminAuthorizationPolicy({
    logger: { warn },
    hrAdministrationScopeResolver: {
      resolveForActor: async () => ({ rootOrganizationIds: [10], organizationIds: [10] }),
    },
  });
  const authorization = await policy.getUserAuthorization({ userId: 7, username: "hr", roles: ["iam:hr-admin"] });
  const { service, recordAuditLog } = fixture(user);
  const failure = await captureRejection(
    service.updateUserStatus("zhangsan", UserStatus.Pause, undefined, authorization),
  );
  expect(failure).toMatchObject({ httpStatus: 403 });
  expect(recordAuditLog).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "admin.user.updateStatus",
      resourceIdentifier: "zhangsan",
      reasonCode: "USER_NOT_HR_MANAGED",
    }),
    "admin mutation authorization denied",
  );
});
