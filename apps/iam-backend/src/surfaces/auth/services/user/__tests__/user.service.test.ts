import { describe, expect, mock, test } from "bun:test";
import { UserNotFoundError, UserPasswordUnchangedError } from "@backend/directory/domain/user";
import type { SubjectAccessMutationReceipt } from "@backend/identity/subject-access";
import { createImmediateUnitOfWork } from "@backend/platform/unit-of-work/testing";
import { createApiPasswordHasher } from "@backend/surfaces/auth/composition/runtime/password-hasher";
import { createUserService, type UserServiceDeps } from "@backend/surfaces/auth/services/user/user.service";
import { createUserPasswordHelper } from "@backend/surfaces/auth/services/user/user-password.helper";
import { UserStatus, UserType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";

const EXISTING_BCRYPT_TS_8_HASH = "$2b$04$ZwwFh9CSK/owUc7IdLKdFOPiqfxmljguVbVqfGRZq8J9tkkdrcxH2";
const subjectAccessMutationReceipt: SubjectAccessMutationReceipt = {
  subjectIdentifier: "11111111-1111-4111-8111-111111111111",
  transitionId: "20000000-0000-4000-8000-000000000002",
  ownerToken: "20000000-0000-4000-8000-000000000003",
};

function createDeps(pauseError?: Error) {
  const user = {
    id: 1,
    subjectIdentifier: "11111111-1111-4111-8111-111111111111",
    username: "zhangsan",
    name: "张三",
    userType: UserType.Formal,
    password: "hashed:oldPass123",
    mobile: "13800000000",
    wxId: null,
    status: UserStatus.Enable,
    orderNum: 0,
    isDelete: false,
    customAttributes: {},
    createTime: new Date(),
    updateTime: new Date(),
  };
  const tx = {
    subjectAccessMutation: {
      runMutation: async <T>(_receipt: SubjectAccessMutationReceipt, mutation: () => Promise<T>) => await mutation(),
    },
    userRepository: {
      getUserByUsername: async () => user,
      setMobile: async () => user,
      setPassword: mock(async (_userId: number, _password: string) => user),
      updateEnabledUserStatus: mock(async () => user),
    },
    auditLogWriter: { recordAuditLog: async () => undefined },
    userDocumentInvalidation: {
      recordChanges: mock(async () => undefined),
    },
  };
  const documentQuery = {
    getLoginProfileByUserId: async () => user,
    getMobileByUsername: mock<() => Promise<string | null>>(async () => user.mobile),
  };
  const userRepository = {
    getUserById: async () => user,
    findUserIdentityByUsername: mock<() => Promise<{ id: number } | null>>(async () => ({ id: user.id })),
    getUserByMobile: async () => user,
    getUserByUsername: async () => user,
    getUserByWxId: async () => user,
    getUserBySubjectIdentifier: async () => user,
  };
  const deps: UserServiceDeps = {
    mobileBinding: { consumeBindingCode: async () => undefined },
    passwordHelper: {
      assertStrongPassword() {},
      hashUserPassword: async (password) => `hashed:${password}`,
      verifyUserPassword: async (_user, password) => password === "oldPass123",
    },
    sessionRevocation: {
      revokeUserSessions: mock(async () => undefined),
    },
    subjectAccessLifecycle: {
      run: async (input) => {
        if (pauseError) throw pauseError;
        expect(input).toMatchObject({ subjectIdentifier: user.subjectIdentifier, disposition: "disabled" });
        const result = await input.mutate(subjectAccessMutationReceipt);
        await input.revokeSessions?.(result, {
          invalidatedSubjectAccessTransitionId: "20000000-0000-4000-8000-000000000001",
        });
        return result;
      },
    },
    uow: createImmediateUnitOfWork(tx),
    documentQuery,
    userRepository,
  };
  return { ...deps, tx, user, documentQuery, userRepository };
}

describe("createUserService", () => {
  test.each(["13800000000", null])("returns only the published mobile for account recovery: %s", async (mobile) => {
    const deps = createDeps();
    deps.documentQuery.getMobileByUsername.mockResolvedValue(mobile);
    const result = await createUserService(deps).getUserMobileByUsername("zhangsan");
    expect(result).toBe(mobile);
  });

  test("returns null only when a missing Profile belongs to an absent account", async () => {
    const deps = createDeps();
    deps.documentQuery.getMobileByUsername.mockRejectedValue(new UserNotFoundError("用户画像不存在"));
    deps.userRepository.findUserIdentityByUsername.mockResolvedValue(null);
    const result = await createUserService(deps).getUserMobileByUsername("unknown");
    expect(result).toBeNull();
    expect(deps.userRepository.findUserIdentityByUsername).toHaveBeenCalledWith("unknown");
  });

  test.each([new UserNotFoundError("用户画像不存在"), new Error("database unavailable")])(
    "preserves Profile failures for an existing account: %s",
    async (error) => {
      const deps = createDeps();
      deps.documentQuery.getMobileByUsername.mockRejectedValue(error);
      const failure = await captureRejection(createUserService(deps).getUserMobileByUsername("zhangsan"));
      expect(failure).toBe(error);
    },
  );

  test("changes an existing bcrypt password through the production runtime hasher", async () => {
    const deps = createDeps();
    deps.user.password = EXISTING_BCRYPT_TS_8_HASH;
    const passwordHelper = createUserPasswordHelper({ passwordHasher: createApiPasswordHasher(4) });
    deps.tx.userRepository.setPassword.mockImplementation(async (_userId: number, password: string) => {
      deps.user.password = password;
      return deps.user;
    });
    const service = createUserService({ ...deps, passwordHelper });

    expect(await service.checkPassword("zhangsan", "Existing123!")).toBe(true);
    expect(await service.checkPassword("zhangsan", "Wrong123!")).toBe(false);
    expect(await service.setPassword("zhangsan", "Existing123!", "NewSecret123!")).toBe(true);
    expect(await service.checkPassword("zhangsan", "NewSecret123!")).toBe(true);
    expect(await service.checkPassword("zhangsan", "Existing123!")).toBe(false);
  });

  test("rejects unchanged password with domain bad request error", async () => {
    const deps = createDeps();
    const service = createUserService(deps);

    const failure = await captureRejection(service.setPassword("zhangsan", "oldPass123", "oldPass123"));
    expect(failure).toBeInstanceOf(UserPasswordUnchangedError);
    expect(deps.tx.userRepository.setPassword).not.toHaveBeenCalled();
  });

  test("marks profile dirty when pausing an enabled user", async () => {
    const deps = createDeps();
    const service = createUserService(deps);

    expect(await service.pauseEnabledUser(1)).toMatchObject({ id: 1 });

    expect(deps.tx.userRepository.updateEnabledUserStatus).toHaveBeenCalledWith(1, UserStatus.Pause);
    expect(deps.tx.userDocumentInvalidation.recordChanges).toHaveBeenCalledWith([{ kind: "user", userId: 1 }]);
    expect(deps.sessionRevocation.revokeUserSessions).toHaveBeenCalledWith({
      subjectIdentifier: deps.user.subjectIdentifier,
      reason: "user_disabled",
      onlySubjectAccessTransitionId: "20000000-0000-4000-8000-000000000001",
    });
  });

  test("does not mutate when Subject Access cannot pre-block a pause", async () => {
    const barrierError = new Error("subject access unavailable");
    const deps = createDeps(barrierError);
    const service = createUserService(deps);

    const failure = await captureRejection(service.pauseEnabledUser(1));
    expect(failure).toBe(barrierError);

    expect(deps.tx.userRepository.updateEnabledUserStatus).not.toHaveBeenCalled();
    expect(deps.tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
    expect(deps.sessionRevocation.revokeUserSessions).not.toHaveBeenCalled();
  });
});
