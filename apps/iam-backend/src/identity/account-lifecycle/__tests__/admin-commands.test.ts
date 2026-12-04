import { expect, mock, test } from "bun:test";
import {
  createSourceCommandTestUnitOfWork,
  unexpectedTestCall,
} from "@backend/directory/admin/__tests__/source-command-fixture";
import { createAdminAuthorizationPolicy } from "@backend/directory/authorization/admin";
import { UserStatus, UserType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { createAdminUserCommands } from "../admin-commands";
import { bindAdminUserParticipants } from "../internal/admin-user-participants";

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

function fixture(target: typeof user) {
  const readUser = async () => target;
  const getOpenEmploymentOrganizationIdsByUserId = async () => [10];
  const recordAuditLog = mock(unexpectedTestCall);
  const service = createAdminUserCommands(
    {
      userRepository: {
        getAnyUserByUsername: readUser,
        getUserByUsernameForAdmin: readUser,
        getOpenEmploymentOrganizationIdsByUserId,
      },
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
      recordUserDocumentChanges: unexpectedTestCall,
      uow: createSourceCommandTestUnitOfWork(),
    },
    (tx, recordUserDocumentChanges) => {
      const participants = bindAdminUserParticipants(tx, recordUserDocumentChanges);
      return {
        ...participants,
        userRepository: {
          ...participants.userRepository,
          lockUserByUsername: readUser,
          getOpenEmploymentOrganizationIdsByUserId,
          updateUserByUsername: async () => null,
        },
        auditService: { recordAuditLog },
        subjectAccessMutation: { runMutation: (_receipt, mutate) => mutate() },
      };
    },
  );
  return { service, recordAuditLog };
}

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
