import { describe, expect, mock, test } from "bun:test";
import { createAdminAuthorizationPolicy } from "@admin-api/services/admin-authorization/admin-authorization.policy";
import { createFakeClock, createImmediateUnitOfWork } from "@admin-api/testing/fakes";
import type {
  ResignUserTransactionPorts,
  ResignUserUseCaseDeps,
} from "@admin-api/use-cases/employment/resign-user/resign-user.port";
import { createResignUserUseCase } from "@admin-api/use-cases/employment/resign-user/resign-user.use-case";
import { UserStatus } from "@iam/contracts";
import type { SubjectAccessMutationReceipt } from "@iam/subject-access";
import type { SubjectAccessLifecycleRunInput } from "@iam/subject-access/lifecycle";
import { captureRejection } from "@iam/test-support/assertions";

const subjectIdentifier = "00000000-0000-4000-8000-000000000001";
const previousSubjectAccessTransitionId = "20000000-0000-4000-8000-000000000001";
const subjectAccessMutationReceipt: SubjectAccessMutationReceipt = {
  subjectIdentifier,
  transitionId: "10000000-0000-4000-8000-000000000001",
  ownerToken: "10000000-0000-4000-8000-000000000002",
};
const defaultTarget = {
  id: 1,
  subjectIdentifier,
  username: "zhangsan",
  name: "张三",
  status: UserStatus.Enable,
  isDelete: false,
} as const;

function createSubjectAccessMutation(): ResignUserTransactionPorts["subjectAccessMutation"] {
  return {
    runMutation: async <T>(_receipt: SubjectAccessMutationReceipt, mutation: () => Promise<T>) => await mutation(),
  };
}

function createSessionRevocation() {
  const revokeUserSessions = mock(async () => undefined);
  return {
    revokeUserSessions,
    prepareUserSessionRevocation: mock(async () => ({ revoke: revokeUserSessions })),
  };
}

function createResponsibilityParentLifecycle(changed = false) {
  return {
    lockAssignmentsForEmployments: mock(async () => []),
    endOpenAssignmentsForUserResignation: mock(async () => changed),
  };
}

function createSubjectAccessLifecycle(preBlockError?: Error) {
  const runSpy = mock(() => undefined);
  async function run<Result>(input: SubjectAccessLifecycleRunInput<Result>): Promise<Result> {
    runSpy();
    if (preBlockError) throw preBlockError;
    const result = await input.mutate(subjectAccessMutationReceipt);
    try {
      await input.revokeSessions?.(result, {
        invalidatedSubjectAccessTransitionId: previousSubjectAccessTransitionId,
      });
    } catch {
      // Session revocation remains best-effort after the account mutation commits.
    }
    return result;
  }
  return { run, runSpy };
}

type UserReader = ResignUserUseCaseDeps["userReader"];

function createUserReader(
  value: Awaited<ReturnType<UserReader["getUserByUsernameForAdmin"]>> = defaultTarget,
  openOrganizationIds: number[] = [],
  endedOrganizationIds: number[] = [],
) {
  return {
    getUserByUsernameForAdmin: mock(async () => value),
    getUserByUsernameIncludingDeletedForAuthorization: mock(async () => value),
    getOpenEmploymentOrganizationIdsByUserId: mock(async () => openOrganizationIds),
    getEndedEmploymentOrganizationIdsByUserId: mock(async () => endedOrganizationIds),
  };
}

function createUserStore(
  overrides: Partial<ResignUserTransactionPorts["userStore"]> = {},
): ResignUserTransactionPorts["userStore"] {
  return {
    lockUserByUsername: mock(async () => defaultTarget),
    getUserByUsernameForAdmin: mock(async () => defaultTarget),
    getUserByUsernameIncludingDeletedForAuthorization: mock(async () => defaultTarget),
    getOpenEmploymentOrganizationIdsByUserId: mock(async () => []),
    getEndedEmploymentOrganizationIdsByUserId: mock(async () => []),
    updateUserByUsername: mock(async () => defaultTarget),
    ...overrides,
  };
}

async function createScopedAuthorization(organizationIds = [10]) {
  return await createAdminAuthorizationPolicy({
    logger: { warn: mock() },
    hrAdministrationScopeResolver: {
      resolveForActor: async () => ({
        rootOrganizationIds: [organizationIds[0]!],
        organizationIds,
      }),
    },
  }).getUserAuthorization({
    userId: 99,
    username: "hr-admin",
    roles: ["iam:hr-admin"],
  });
}

function createTransaction(userStore = createUserStore()): ResignUserTransactionPorts {
  return {
    auditLogWriter: { recordAuditLog: mock(async () => undefined) },
    subjectAccessMutation: createSubjectAccessMutation(),
    employmentStore: {
      getOpenEmploymentIdsByUserId: mock(async () => []),
      lockEmploymentsByIds: mock(async () => []),
      updateEmploymentRecord: mock(async () => {
        throw new Error("unexpected employment write");
      }),
    },
    responsibilityParentLifecycle: createResponsibilityParentLifecycle(),
    userDocumentInvalidation: { recordChanges: mock(async () => undefined) },
    userStore,
  };
}

function fixture(overrides: Partial<ResignUserUseCaseDeps> = {}, tx = createTransaction()) {
  const sessionRevocation = createSessionRevocation();
  const lifecycle = createSubjectAccessLifecycle();
  const useCase = createResignUserUseCase({
    clock: createFakeClock(),
    sessionRevocation,
    subjectAccessLifecycle: lifecycle,
    uow: createImmediateUnitOfWork(tx),
    userReader: createUserReader(),
    ...overrides,
  });
  return { useCase, tx, sessionRevocation, lifecycle };
}

describe("createResignUserUseCase", () => {
  test("propagates an unknown transaction outcome without claiming business commit", async () => {
    const sentinel = new Error("transaction completion unknown");
    const tx = createTransaction();
    const useCase = createResignUserUseCase({
      clock: createFakeClock(),
      sessionRevocation: createSessionRevocation(),
      subjectAccessLifecycle: createSubjectAccessLifecycle(),
      userReader: createUserReader(),
      uow: {
        transaction: async (callback) => {
          await callback({ ...tx, afterCommit: { required: mock(), bestEffort: mock() } });
          throw sentinel;
        },
      },
    });
    const failure = await captureRejection(useCase.execute({ username: "zhangsan" }));
    expect(failure).toBe(sentinel);
  });

  test("pre-block failure prevents transaction and Session work", async () => {
    const sentinel = new Error("subject access unavailable");
    const tx = createTransaction();
    const sessionRevocation = createSessionRevocation();
    const useCase = createResignUserUseCase({
      clock: createFakeClock(),
      sessionRevocation,
      subjectAccessLifecycle: createSubjectAccessLifecycle(sentinel),
      userReader: createUserReader(),
      uow: createImmediateUnitOfWork(tx),
    });
    const failure = await captureRejection(useCase.execute({ username: "zhangsan" }));
    expect(failure).toBe(sentinel);
    expect(tx.userStore.lockUserByUsername).not.toHaveBeenCalled();
    expect(tx.auditLogWriter.recordAuditLog).not.toHaveBeenCalled();
    expect(sessionRevocation.revokeUserSessions).not.toHaveBeenCalled();
  });

  test("missing target stops before Subject Access and transaction work", async () => {
    const lifecycle = createSubjectAccessLifecycle();
    const useCase = createResignUserUseCase({
      clock: createFakeClock(),
      sessionRevocation: createSessionRevocation(),
      subjectAccessLifecycle: lifecycle,
      userReader: createUserReader(null),
      uow: createImmediateUnitOfWork(createTransaction()),
    });
    const failure = await captureRejection(useCase.execute({ username: "missing" }));
    expect(failure).toMatchObject({ httpStatus: 404 });
    expect(lifecycle.runSpy).not.toHaveBeenCalled();
  });

  test("rejects an HR target with any out-of-scope Open Employment before Subject Access starts", async () => {
    const authorization = await createScopedAuthorization();
    const { useCase, tx, lifecycle } = fixture({ userReader: createUserReader(defaultTarget, [10, 20]) });

    const failure = await captureRejection(
      useCase.execute(
        { username: "zhangsan" },
        {
          authorization,
          auditContext: {
            actorType: "admin",
            actorUserId: defaultTarget.id,
          },
        },
      ),
    );

    expect(failure).toMatchObject({ httpStatus: 403 });
    expect(lifecycle.runSpy).not.toHaveBeenCalled();
    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
  });

  test.each([
    ["enabled", UserStatus.Enable, false, [10]],
    ["paused", UserStatus.Pause, false, [10]],
    ["disabled with no history", UserStatus.Disable, false, []],
    ["disabled with outside history", UserStatus.Disable, false, [20]],
    ["deleted", UserStatus.Disable, true, [10]],
  ] as const)(
    "rejects an HR resignation retry before Subject Access when the User is %s",
    async (_, status, isDelete, ended) => {
      const target = { ...defaultTarget, status, isDelete };
      const { lifecycle, useCase } = fixture({ userReader: createUserReader(target, [], [...ended]) });
      const authorization = await createScopedAuthorization();
      const failure = await captureRejection(useCase.execute({ username: "zhangsan" }, { authorization }));

      expect(failure).toMatchObject({ httpStatus: 403 });
      expect(lifecycle.runSpy).not.toHaveBeenCalled();
    },
  );

  test("rechecks HR resignation scope inside the transaction before any business write", async () => {
    const rootReader = createUserReader(defaultTarget, [10]);
    const tx = createTransaction(createUserStore(createUserReader(defaultTarget, [10, 20])));
    const { useCase, sessionRevocation } = fixture({ userReader: rootReader }, tx);

    const failure = await captureRejection(
      useCase.execute({ username: "zhangsan" }, { authorization: await createScopedAuthorization() }),
    );

    expect(failure).toMatchObject({ httpStatus: 403 });
    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
    expect(tx.userStore.updateUserByUsername).not.toHaveBeenCalled();
    expect(tx.auditLogWriter.recordAuditLog).not.toHaveBeenCalled();
    expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
    expect(sessionRevocation.revokeUserSessions).not.toHaveBeenCalled();
  });

  test("rechecks HR scope after the complete responsibility lock wait", async () => {
    const tx = createTransaction();
    let locked = false;
    tx.userStore.getOpenEmploymentOrganizationIdsByUserId = mock(async () => (locked ? [10, 20] : [10]));
    tx.responsibilityParentLifecycle.lockAssignmentsForEmployments = mock(async () => {
      locked = true;
      return [];
    });
    const { useCase } = fixture({ userReader: createUserReader(defaultTarget, [10]) }, tx);
    const authorization = await createScopedAuthorization();
    const failure = await captureRejection(useCase.execute({ username: "zhangsan" }, { authorization }));

    expect(locked).toBe(true);
    expect(failure).toMatchObject({ httpStatus: 403 });
    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
    expect(tx.userStore.updateUserByUsername).not.toHaveBeenCalled();
    expect(tx.auditLogWriter.recordAuditLog).not.toHaveBeenCalled();
    expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
  });

  test("treats only the scoped completed shape as a no-op retry and revokes Sessions again", async () => {
    const target = { ...defaultTarget, status: UserStatus.Disable };
    const userReader = createUserReader(target, [], [10]);
    const tx = createTransaction(
      createUserStore({
        ...createUserReader(target, [], [10]),
        lockUserByUsername: mock(async () => target),
        updateUserByUsername: mock(async () => target),
      }),
    );
    const { useCase, sessionRevocation } = fixture({ userReader }, tx);

    const result = await useCase.execute(
      { username: "zhangsan" },
      { authorization: await createScopedAuthorization() },
    );

    expect(result).toEqual({ changed: false, result: null });

    expect(tx.employmentStore.updateEmploymentRecord).not.toHaveBeenCalled();
    expect(tx.responsibilityParentLifecycle.endOpenAssignmentsForUserResignation).toHaveBeenCalledWith(
      expect.objectContaining({ selectedAssignments: [] }),
    );
    expect(tx.userStore.updateUserByUsername).not.toHaveBeenCalled();
    expect(tx.auditLogWriter.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "admin.employment.resign_user",
        details: expect.objectContaining({ changed: false }),
      }),
    );
    expect(tx.userDocumentInvalidation.recordChanges).not.toHaveBeenCalled();
    expect(sessionRevocation.revokeUserSessions).toHaveBeenCalledTimes(1);
  });
});
