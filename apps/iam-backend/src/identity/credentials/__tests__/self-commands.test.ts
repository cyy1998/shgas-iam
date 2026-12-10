import { describe, expect, mock, test } from "bun:test";
import { createSourceCommandTestUnitOfWork } from "@backend/directory/admin/__tests__/source-command-fixture";
import { InvalidOldPasswordError, UserNotFoundError, UserPasswordUnchangedError } from "@backend/directory/domain/user";
import { createAuthUserFacts } from "@backend/directory/user/auth-facts";
import { createPasswordHasher } from "@backend/platform/runtime/password-hasher";
import { UserStatus, UserType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { createUserPasswordHelper } from "../password-hasher";
import { createUserSelfCommands, type UserSelfCommandsDeps } from "../self-commands";

const EXISTING_BCRYPT_TS_8_HASH = "$2b$04$ZwwFh9CSK/owUc7IdLKdFOPiqfxmljguVbVqfGRZq8J9tkkdrcxH2";
async function createDeps() {
  const user = {
    id: 1,
    accessVersion: 1,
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
  const uow = createSourceCommandTestUnitOfWork();
  const facts = await uow.transaction(async (tx) => createAuthUserFacts(tx.db));
  const outerAuditLog = mock(async () => undefined);
  const txAuditLog = mock(async () => undefined);
  const tx = {
    userRepository: {
      ...facts,
      getUserByUsername: mock(async () => user),
      getActivePasswordHashByUserId: mock<() => Promise<{ password: string | null } | null>>(async () => ({
        password: user.password,
      })),
      setMobile: async () => ({ id: user.id }),
      compareAndSetPassword: mock<
        (userId: number, expectedPasswordHash: string, password: string) => Promise<{ id: number } | null>
      >(async (_userId, expectedPasswordHash) => (expectedPasswordHash === user.password ? { id: user.id } : null)),
      setPassword: mock(async (_userId: number, _password: string) => user),
      updateEnabledUserStatus: mock(async () => user),
    },
    auditLogWriter: { recordAuditLog: txAuditLog },
  };
  const documentQuery = {
    getLoginProfileByUserId: async () => user,
    getMobileByUsername: mock<() => Promise<string | null>>(async () => user.mobile),
  };
  const userRepository = {
    ...facts,
    getUserById: async () => user,
    findUserIdentityByUsername: mock<() => Promise<{ id: number } | null>>(async () => ({ id: user.id })),
    getUserByMobile: async () => user,
    getUserByUsername: mock(async () => user),
    getUserByWxId: async () => user,
    getUserBySubjectIdentifier: async () => user,
    getSelfAccountBySubjectIdentifier: async () => user,
  };
  const recordChanges = mock(async (_changes: readonly { kind: "user"; userId: number }[]) => undefined);
  const revokeUserSessions = mock(async () => undefined);
  const deps = {
    auditLogWriter: { recordAuditLog: outerAuditLog },
    consumeBindingCode: async () => undefined,
    passwordHelper: {
      assertStrongPassword() {},
      hashUserPassword: mock(async (password: string) => `hashed:${password}`),
      verifyUserPassword: mock(
        async (_user: { password: string | null }, password: string) => password === "oldPass123",
      ),
    },
    invalidateSubjectAccess: mock(async () => undefined),
    revokeUserSessions,
    uow,
    ...documentQuery,
    userRepository,
    recordUserDocumentChange: async (_tx, change) => await recordChanges([change]),
  } satisfies UserSelfCommandsDeps;
  return {
    ...deps,
    tx,
    user,
    documentQuery,
    userRepository,
    outerAuditLog,
    txAuditLog,
    recordChanges,
    revokeUserSessions,
  };
}

describe("createUserSelfCommands", () => {
  test.each(["13800000000", null])("returns only the published mobile for account recovery: %s", async (mobile) => {
    const deps = await createDeps();
    deps.documentQuery.getMobileByUsername.mockResolvedValue(mobile);
    const result = await createUserSelfCommands(deps, () => deps.tx).getUserMobileByUsername("zhangsan");
    expect(result).toBe(mobile);
  });

  test("returns null only when a missing Profile belongs to an absent account", async () => {
    const deps = await createDeps();
    deps.documentQuery.getMobileByUsername.mockRejectedValue(new UserNotFoundError("用户画像不存在"));
    deps.userRepository.findUserIdentityByUsername.mockResolvedValue(null);
    const result = await createUserSelfCommands(deps, () => deps.tx).getUserMobileByUsername("unknown");
    expect(result).toBeNull();
    expect(deps.userRepository.findUserIdentityByUsername).toHaveBeenCalledWith("unknown");
  });

  test.each([new UserNotFoundError("用户画像不存在"), new Error("database unavailable")])(
    "preserves Profile failures for an existing account: %s",
    async (error) => {
      const deps = await createDeps();
      deps.documentQuery.getMobileByUsername.mockRejectedValue(error);
      const failure = await captureRejection(
        createUserSelfCommands(deps, () => deps.tx).getUserMobileByUsername("zhangsan"),
      );
      expect(failure).toBe(error);
    },
  );

  test("changes an existing bcrypt password through the production runtime hasher", async () => {
    const deps = await createDeps();
    deps.user.password = EXISTING_BCRYPT_TS_8_HASH;
    const passwordHelper = createUserPasswordHelper(createPasswordHasher(4));
    deps.tx.userRepository.compareAndSetPassword.mockImplementation(
      async (_userId: number, expectedHash: string, password: string) => {
        if (deps.user.password !== expectedHash) return null;
        deps.user.password = password;
        return { id: deps.user.id };
      },
    );
    const service = createUserSelfCommands({ ...deps, passwordHelper }, () => deps.tx);

    expect(await service.checkPassword("zhangsan", "Existing123!")).toBe(true);
    expect(await service.checkPassword("zhangsan", "Wrong123!")).toBe(false);
    expect(await service.setPassword("zhangsan", "Existing123!", "NewSecret123!")).toBe(true);
    expect(await service.checkPassword("zhangsan", "NewSecret123!")).toBe(true);
    expect(await service.checkPassword("zhangsan", "Existing123!")).toBe(false);
  });

  test("rejects unchanged password with domain bad request error without entering a transaction", async () => {
    const deps = await createDeps();
    let txCalls = 0;
    const uow: UserSelfCommandsDeps["uow"] = {
      transaction: async (work, options) => {
        txCalls += 1;
        return await deps.uow.transaction(work, options);
      },
    };
    const service = createUserSelfCommands({ ...deps, uow }, () => deps.tx);

    const failure = await captureRejection(service.setPassword("zhangsan", "oldPass123", "oldPass123"));
    expect(failure).toBeInstanceOf(UserPasswordUnchangedError);
    expect(txCalls).toBe(0);
    expect(deps.tx.userRepository.compareAndSetPassword).not.toHaveBeenCalled();
  });

  test("verifies and hashes outside the transaction, reuses preloaded accounts, and records invalid-old-password audit outside tx", async () => {
    const deps = await createDeps();
    const events: string[] = [];
    let txCalls = 0;
    const uow: UserSelfCommandsDeps["uow"] = {
      transaction: async (work, options) => {
        txCalls += 1;
        events.push("tx.begin");
        return await deps.uow.transaction(work, options);
      },
    };
    const service = createUserSelfCommands(
      {
        ...deps,
        uow,
        passwordHelper: {
          assertStrongPassword() {
            events.push("assertStrong");
          },
          verifyUserPassword: async (_u, pwd) => {
            events.push("verify");
            return pwd === "oldPass123";
          },
          hashUserPassword: async (pwd) => {
            events.push("hash");
            return `hashed:${pwd}`;
          },
        },
      },
      () => deps.tx,
    );

    const wrong = await captureRejection(service.setPassword(deps.user, "wrongPass123", "NewSecret123!"));
    expect(wrong).toBeInstanceOf(InvalidOldPasswordError);
    expect(txCalls).toBe(0);
    expect(deps.userRepository.getUserByUsername).not.toHaveBeenCalled();
    expect(deps.outerAuditLog).toHaveBeenCalledTimes(1);
    expect(deps.txAuditLog).not.toHaveBeenCalled();

    events.length = 0;
    expect(await service.setPassword(deps.user, "oldPass123", "NewSecret123!")).toBe(true);
    expect(events).toEqual(["verify", "assertStrong", "hash", "tx.begin"]);
    expect(txCalls).toBe(1);
    expect(deps.userRepository.getUserByUsername).not.toHaveBeenCalled();
    expect(deps.tx.userRepository.compareAndSetPassword).toHaveBeenCalledWith(
      1,
      "hashed:oldPass123",
      "hashed:NewSecret123!",
    );
    expect(deps.txAuditLog).toHaveBeenCalledTimes(1);
  });

  test("rejects concurrent password change or disable without recording success audit", async () => {
    const deps = await createDeps();
    deps.tx.userRepository.compareAndSetPassword.mockResolvedValue(null);
    const service = createUserSelfCommands(deps, () => deps.tx);

    const racedPassword = await captureRejection(service.setPassword(deps.user, "oldPass123", "NewSecret123!"));
    expect(racedPassword).toBeInstanceOf(InvalidOldPasswordError);
    expect(deps.txAuditLog).not.toHaveBeenCalled();
    expect(deps.outerAuditLog).toHaveBeenCalledTimes(1);

    deps.tx.userRepository.getActivePasswordHashByUserId.mockResolvedValue(null);
    const disabled = await captureRejection(service.setPassword(deps.user, "oldPass123", "NewSecret123!"));
    expect(disabled).toBeInstanceOf(UserNotFoundError);
    expect(deps.txAuditLog).not.toHaveBeenCalled();
    expect(deps.outerAuditLog).toHaveBeenCalledTimes(1);
  });

  test("marks profile dirty when pausing an enabled user", async () => {
    const deps = await createDeps();
    const service = createUserSelfCommands(deps, () => deps.tx);

    expect(await service.pauseEnabledUser(1)).toMatchObject({ id: 1 });

    expect(deps.tx.userRepository.updateEnabledUserStatus).toHaveBeenCalledWith(1, UserStatus.Pause);
    expect(deps.invalidateSubjectAccess).toHaveBeenCalledWith(deps.user.subjectIdentifier);
    expect(deps.recordChanges).toHaveBeenCalledWith([{ kind: "user", userId: 1 }]);
    expect(deps.revokeUserSessions).toHaveBeenCalledWith({
      subjectIdentifier: deps.user.subjectIdentifier,
      reason: "user_disabled",
      onlyBeforeAccessVersion: deps.user.accessVersion,
    });
  });
});
