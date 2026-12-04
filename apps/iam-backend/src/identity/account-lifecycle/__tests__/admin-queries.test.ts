import { expect, mock, test } from "bun:test";
import { unexpectedTestCall } from "@backend/directory/admin/__tests__/source-command-fixture";
import { UserDetailDtoSchema } from "@backend/directory/user/admin-queries";
import { createSubjectAccessOperations, SubjectAccessPermissionRequiredError } from "@backend/identity/subject-access";
import { UserStatus, UserType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { createAdminAccountQueries } from "../admin-queries";

const user = {
  id: 1,
  subjectIdentifier: "00000000-0000-4000-8000-000000000001",
  username: "admin",
  name: "Admin",
  wxId: null,
  mobile: null,
  password: null,
  orderNum: 0,
  userType: UserType.Formal,
  status: UserStatus.Enable,
  isDelete: false,
  customAttributes: {},
  createTime: new Date("2026-01-01"),
  updateTime: new Date("2026-01-01"),
};

test("permitted Admin profile reads require an active operation before lookup and at delivery", async () => {
  const { createOperation } = createSubjectAccessOperations({
    barrier: { readCommittedTransitionId: async () => "10000000-0000-4000-8000-000000000001" },
    revocation: { revokePrincipalSession: unexpectedTestCall, revokeUserSessions: unexpectedTestCall },
  });
  const operation = createOperation();
  const getUserBySubjectIdentifierForPermittedAdmin = mock(async () => user);
  const queries = createAdminAccountQueries({
    getUserBySubjectIdentifierForPermittedAdmin,
    async getUserDetailForAdmin() {
      await Promise.resolve();
      operation.close();
      return UserDetailDtoSchema.parse(user);
    },
  });
  const read = () => queries.getUserDetailForPermittedAdmin(operation, user.subjectIdentifier);

  expect(await captureRejection(read())).toBeInstanceOf(SubjectAccessPermissionRequiredError);
  expect(getUserBySubjectIdentifierForPermittedAdmin).not.toHaveBeenCalled();

  await operation.acquireForAuthentication(user.subjectIdentifier);
  expect(await captureRejection(read())).toBeInstanceOf(SubjectAccessPermissionRequiredError);
  expect(getUserBySubjectIdentifierForPermittedAdmin).toHaveBeenCalledTimes(1);
});
